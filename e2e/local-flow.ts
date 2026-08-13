import { appendFile, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { startSeller } from "../examples/seller-hono/index.ts";
import { loadStellarDependencies } from "./stellar-testnet.ts";

const e2eDirectory = dirname(fileURLToPath(import.meta.url));
const keysPath = resolve(e2eDirectory, ".testnet-keys.env");
const evidencePath = resolve(e2eDirectory, "..", "docs", "evidence.md");
const extensionResponsesHeader = "EXTENSION-RESPONSES";
const allowedKeys = new Set([
  "CLIENT_STELLAR_PRIVATE_KEY",
  "CLIENT_STELLAR_ADDRESS",
  "CLIENT_EVM_PRIVATE_KEY",
  "CLIENT_SVM_PRIVATE_KEY",
  "SERVER_STELLAR_PRIVATE_KEY",
  "SERVER_STELLAR_ADDRESS",
  "SPARE_STELLAR_PRIVATE_KEY",
  "SPARE_STELLAR_ADDRESS",
  "FACILITATOR_STELLAR_PRIVATE_KEY",
  "FACILITATOR_STELLAR_ADDRESS",
  "STELLAR_TESTNET_CHANNEL_SECRETS",
  "STELLAR_TESTNET_CHANNEL_ADDRESSES",
  "STELLAR_TESTNET_FEE_SECRET",
  "STELLAR_TESTNET_FEE_ADDRESS",
  "STELLAR_TESTNET_UPTO_SPENDER_SECRET",
  "STELLAR_TESTNET_UPTO_SPENDER_ADDRESS",
  "PLAY_ISSUER_PRIVATE_KEY",
  "PLAY_ISSUER_ADDRESS",
  "PLAY_SAC_CONTRACT",
]);

const parseEnvFile = (content: string): Record<string, string> => {
  const entries: Record<string, string> = {};
  for (const line of content.split(/\r?\n/u)) {
    if (line === "") continue;
    const match = /^([A-Z][A-Z0-9_]*)=([^\r\n]*)$/u.exec(line);
    if (!match || !allowedKeys.has(match[1]) || Object.hasOwn(entries, match[1])) {
      throw new Error("The testnet key file has an unexpected entry");
    }
    entries[match[1]] = match[2];
  }
  return entries;
};

const required = (entries: Record<string, string>, key: string): string => {
  const value = entries[key];
  if (!value) throw new Error(`Run setup-play.ts first: ${key} is absent`);
  return value;
};

const pause = (milliseconds: number): Promise<void> => new Promise((resolvePause) => {
  setTimeout(resolvePause, milliseconds);
});

const decodeExtensionResponse = (value: string): any => {
  try {
    return JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  } catch {
    throw new Error("Facilitator returned an invalid EXTENSION-RESPONSES header");
  }
};

/** Record a successful proof once; callers cannot create evidence without a transaction hash. */
export const recordBazaarEvidence = async (
  settleTx: string,
  targetPath = evidencePath,
  now: Date = new Date(),
): Promise<void> => {
  if (!/^[0-9a-f]{64}$/iu.test(settleTx)) {
    throw new Error("Cannot record Bazaar evidence without a Stellar transaction hash");
  }
  const existing = await readFile(targetPath, "utf8");
  const alreadyRecorded = existing.split(/\r?\n/u).some((line) =>
    line.includes(`settled \`${settleTx}\``) && line.includes("bazaar-local-flow"),
  );
  if (alreadyRecorded) return;
  const date = now.toISOString().slice(0, 10);
  await appendFile(
    targetPath,
    `${date} | stellar:testnet | exact | settled \`${settleTx}\` | \`bazaar-local-flow\`\n`,
    "utf8",
  );
};

/**
 * Compatibility for the kit's current Payer wire path: it preserves payment
 * fields but does not copy challenge extensions into PAYMENT-SIGNATURE. This
 * per-flow wrapper retains the 402 extensions and sends the exact values on
 * the signed retry so the facilitator can validate and catalog Bazaar data.
 */
export const createExtensionForwardingFetch = (kit: any, fetchLike: typeof fetch): typeof fetch => {
  let challengeExtensions: Record<string, unknown> | undefined;
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    const signature = headers.get(kit.HEADERS.paymentSignature);
    let forwarded = init;
    if (signature !== null && challengeExtensions !== undefined) {
      const payload = kit.decodePaymentPayload(signature);
      headers.set(kit.HEADERS.paymentSignature, kit.encodePaymentPayload({
        ...payload,
        extensions: { ...(payload.extensions ?? {}), ...challengeExtensions },
      }));
      forwarded = { ...init, headers };
    }

    const response = await fetchLike(input, forwarded);
    if (signature === null && response.status === 402) {
      const encoded = response.headers.get(kit.HEADERS.paymentRequired);
      if (encoded !== null) {
        const extensions = kit.decodePaymentRequired(encoded).extensions;
        if (extensions !== null && typeof extensions === "object" && !Array.isArray(extensions)) {
          challengeExtensions = extensions;
        }
      }
    }
    return response;
  };
};

const main = async (): Promise<void> => {
  const entries = parseEnvFile(await readFile(keysPath, "utf8"));
  const buyerSecret = required(entries, "CLIENT_STELLAR_PRIVATE_KEY");
  const sellerPayTo = required(entries, "SERVER_STELLAR_ADDRESS");
  const asset = required(entries, "PLAY_SAC_CONTRACT");
  const facilitatorUrl = process.env.FACILITATOR_URL ?? "http://127.0.0.1:8402";
  const { kit } = await loadStellarDependencies();
  const seller = await startSeller({
    port: Number(process.env.SELLER_PORT ?? "8404"),
    payTo: sellerPayTo,
    asset,
    facilitatorUrl,
  });

  let echoedSettleExtensionResponse: string | undefined;
  const captureSellerResponse: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    const requestUrl = input instanceof Request
      ? input.url
      : input instanceof URL
        ? input.toString()
        : input;
    if (new URL(requestUrl).pathname === "/convert" && response.status !== 402) {
      echoedSettleExtensionResponse = response.headers.get(extensionResponsesHeader) ?? undefined;
    }
    return response;
  };
  const fetchWithChallengeExtensions = createExtensionForwardingFetch(kit, captureSellerResponse);

  try {
    const network = kit.NETWORKS.testnet;
    const resourceUrl = new URL("/convert?from=USD&to=CRC", seller.url).toString();
    const catalogResourceUrl = new URL("/convert", seller.url).toString();
    const payer = new kit.Payer({
      signer: kit.StellarSigner.fromSecret(buyerSecret, {
        rpc: new kit.StellarRpc(network.rpcUrl),
      }),
      approver: new kit.AutoApprover(),
      fetchLike: fetchWithChallengeExtensions,
      policy: {
        allowedNetworks: [network.caip2],
        originAllowlist: [seller.url],
        payToAllowlist: [sellerPayTo],
        assetAllowlist: [asset],
        maxPaymentUnits: 10_000n,
        windowCapUnits: 10_000n,
        windowSeconds: 3_600,
        maxTimeoutSeconds: 60,
        autoApproveMaxUnits: 0n,
      },
    });
    const paid = await payer.pay(resourceUrl);
    const extensionResponses = seller.extensionResponses();
    if (!extensionResponses.verify || !extensionResponses.settle) {
      throw new Error("Seller did not capture both facilitator EXTENSION-RESPONSES headers");
    }
    if (echoedSettleExtensionResponse !== extensionResponses.settle) {
      throw new Error("Seller did not echo the facilitator EXTENSION-RESPONSES header");
    }
    const verifiedCatalog = decodeExtensionResponse(extensionResponses.verify)?.bazaar;
    if (verifiedCatalog?.status !== "processing") {
      throw new Error("Facilitator did not report Bazaar processing during verification");
    }
    const catalog = decodeExtensionResponse(extensionResponses.settle)?.bazaar;
    if (catalog?.status !== "success") {
      throw new Error("Facilitator did not report successful Bazaar cataloging");
    }

    const deadline = Date.now() + Number(process.env.DISCOVERY_TIMEOUT_MS ?? "30000");
    let listing: any;
    while (Date.now() < deadline) {
      const response = await fetch(new URL("/discovery/resources?limit=100", facilitatorUrl));
      if (response.ok) {
        const body = await response.json() as any;
        listing = (body.items ?? body.resources ?? []).find(
          (candidate: any) => candidate.resource === catalogResourceUrl,
        );
        if (listing) break;
      }
      await pause(500);
    }
    if (!listing) throw new Error("Timed out waiting for the settled seller listing");

    const search = await fetch(
      new URL("/discovery/search?query=deterministic%20fx&limit=10", facilitatorUrl),
    );
    if (!search.ok) throw new Error(`Discovery search returned HTTP ${search.status}`);
    const searchBody = await search.json() as any;
    const candidates: any[] = searchBody.resources ?? searchBody.items ?? [];
    const rank = candidates.findIndex((candidate) => candidate.resource === catalogResourceUrl) + 1;
    if (rank < 1 || rank > 3) throw new Error("Seller listing did not rank in discovery's top three");

    const settleTx = paid.settlement.transaction;
    await recordBazaarEvidence(settleTx);
    process.stdout.write(`settle_tx=${settleTx}\n`);
    process.stdout.write("catalog_status=success\n");
    process.stdout.write(`search_rank<=3 (${rank})\n`);
    process.stdout.write(`verify_extension_responses=${extensionResponses.verify}\n`);
    process.stdout.write(`settle_extension_responses=${extensionResponses.settle}\n`);
    process.stdout.write(`extension_responses=${extensionResponses.settle}\n`);
  } finally {
    await seller.close();
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("Local PLAY flow failed; inspect service and testnet prerequisites without printing key material.\n");
    process.exitCode = 1;
  });
}

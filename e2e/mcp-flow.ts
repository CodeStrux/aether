import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat } from "node:fs/promises";
import { appendFile, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import { startSeller } from "../examples/seller-hono/index.ts";
import { createExtensionForwardingFetch } from "./local-flow.ts";
import { loadStellarDependencies } from "./stellar-testnet.ts";

const e2eDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(e2eDirectory, "..");
const keysPath = resolve(e2eDirectory, ".testnet-keys.env");
const evidencePath = resolve(repositoryRoot, "docs", "evidence.md");
const network = "stellar:testnet";
const inheritedChildEnvironment = [
  "PATH",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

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
    if (match === null || !allowedKeys.has(match[1]!) || Object.hasOwn(entries, match[1]!)) {
      throw new Error("The testnet key file has an unexpected entry");
    }
    entries[match[1]!] = match[2]!;
  }
  return entries;
};

const required = (entries: Record<string, string>, key: string): string => {
  const value = entries[key];
  if (value === undefined || value === "") throw new Error(`Missing required test fixture ${key}`);
  return value;
};

const childEnvironment = (): NodeJS.ProcessEnv => Object.fromEntries(
  inheritedChildEnvironment.flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }),
);

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const asRecord = (value: unknown): Record<string, any> => {
  assertCondition(value !== null && typeof value === "object" && !Array.isArray(value), "Expected object result");
  return value as Record<string, any>;
};

const pause = (milliseconds: number): Promise<void> => new Promise((resolvePause) => {
  setTimeout(resolvePause, milliseconds);
});

const assertLoopbackPortAvailable = (port: number): Promise<void> => new Promise(
  (resolveAvailable, rejectAvailable) => {
    const server = createServer();
    server.once("error", rejectAvailable);
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => error === undefined
        ? resolveAvailable()
        : rejectAvailable(error));
    });
  },
);

export const recordMcpEvidence = async (
  settleTx: string,
  targetPath = evidencePath,
  now: Date = new Date(),
): Promise<void> => {
  if (!/^[0-9a-f]{64}$/iu.test(settleTx)) {
    throw new Error("Cannot record MCP evidence without a Stellar settlement hash");
  }
  const existing = await readFile(targetPath, "utf8");
  const alreadyRecorded = existing.split(/\r?\n/u).some((line) =>
    line.includes(`settled \`${settleTx}\``) && line.includes("`mcp-flow`"),
  );
  if (alreadyRecorded) return;
  await appendFile(
    targetPath,
    `${now.toISOString().slice(0, 10)} | ${network} | exact | settled \`${settleTx}\` | \`mcp-flow\`\n`,
    "utf8",
  );
};

type PendingRequest = Readonly<{
  resolve(value: Record<string, any>): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}>;

class StdioJsonRpc {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, PendingRequest>();
  #nextId = 1;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      let message: Record<string, any>;
      try {
        message = asRecord(JSON.parse(line) as unknown);
      } catch {
        this.#rejectAll(new Error("MCP stdout contained a non-JSON frame"));
        return;
      }
      if (typeof message.id !== "number") return;
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      clearTimeout(pending.timer);
      this.#pending.delete(message.id);
      if (message.error !== undefined) {
        pending.reject(new Error("MCP returned a JSON-RPC error"));
      } else {
        pending.resolve(asRecord(message.result));
      }
    });
    child.on("exit", () => this.#rejectAll(new Error("MCP child exited")));
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  }

  #rejectAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> {
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectRequest(new Error("MCP JSON-RPC request timed out"));
      }, 120_000);
      this.#pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close(): Promise<void> {
    if (this.#child.exitCode !== null) return;
    const exited = new Promise<void>((resolveExit) => this.#child.once("exit", () => resolveExit()));
    this.#child.kill("SIGTERM");
    await exited;
  }
}

const structured = (toolResult: Record<string, any>): Record<string, any> => {
  if (toolResult.structuredContent !== undefined) return asRecord(toolResult.structuredContent);
  const first = Array.isArray(toolResult.content) ? toolResult.content[0] : undefined;
  assertCondition(first?.type === "text" && typeof first.text === "string", "Tool result had no structured content");
  return asRecord(JSON.parse(first.text) as unknown);
};

const callTool = (
  rpc: StdioJsonRpc,
  name: string,
  argumentsValue: Record<string, unknown>,
): Promise<Record<string, any>> => rpc.request("tools/call", {
  name,
  arguments: argumentsValue,
});

const mcpFixtureExtension = (toolName: string) => ({
  info: {
    input: {
      type: "mcp",
      toolName,
      description: "Fixture tool used to prove that v1 refuses MCP proxying.",
      transport: "streamable-http",
      inputSchema: { type: "object", properties: {} },
    },
  },
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      input: {
        type: "object",
        properties: {
          type: { type: "string", const: "mcp" },
          toolName: { type: "string" },
          description: { type: "string" },
          transport: { type: "string", enum: ["streamable-http", "sse"] },
          inputSchema: { type: "object" },
        },
        required: ["type", "toolName", "inputSchema"],
        additionalProperties: true,
      },
    },
    required: ["input"],
  },
});

const mcpCatalogFetch = (
  kit: any,
  fetchLike: typeof fetch,
  toolName: string,
): typeof fetch => {
  let forwardedExtensions: Record<string, unknown> | undefined;
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    const signature = headers.get(kit.HEADERS.paymentSignature);
    let requestInit = init;
    if (signature !== null && forwardedExtensions !== undefined) {
      const payload = kit.decodePaymentPayload(signature);
      headers.set(kit.HEADERS.paymentSignature, kit.encodePaymentPayload({
        ...payload,
        extensions: forwardedExtensions,
      }));
      requestInit = { ...init, headers };
    }

    const response = await fetchLike(input, requestInit);
    if (signature !== null || response.status !== 402) return response;
    const encoded = response.headers.get(kit.HEADERS.paymentRequired);
    if (encoded === null) return response;
    const challenge = kit.decodePaymentRequired(encoded);
    forwardedExtensions = {
      ...(challenge.extensions ?? {}),
      bazaar: mcpFixtureExtension(toolName),
    };
    const rewrittenHeaders = new Headers(response.headers);
    rewrittenHeaders.set(kit.HEADERS.paymentRequired, kit.encodePaymentRequired({
      ...challenge,
      extensions: forwardedExtensions,
    }));
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: rewrittenHeaders,
    });
  };
};

const bootstrapPayment = async (options: Readonly<{
  kit: any;
  signer: any;
  url: string;
  sellerOrigin: string;
  payTo: string;
  asset: string;
  fetchLike: typeof fetch;
}>): Promise<void> => {
  const selectedNetwork = options.kit.NETWORKS.testnet;
  const payer = new options.kit.Payer({
    signer: options.signer,
    approver: new options.kit.AutoApprover(),
    fetchLike: options.fetchLike,
    policy: {
      allowedNetworks: [selectedNetwork.caip2],
      originAllowlist: [options.sellerOrigin],
      payToAllowlist: [options.payTo],
      assetAllowlist: [options.asset],
      maxPaymentUnits: 100_000n,
      windowCapUnits: 100_000n,
      windowSeconds: 3_600,
      maxTimeoutSeconds: 60,
      autoApproveMaxUnits: 100_000n,
    },
  });
  await payer.pay(options.url);
};

const waitForListings = async (
  facilitatorUrl: string,
  expected: (items: Record<string, any>[]) => boolean,
): Promise<Record<string, any>[]> => {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const response = await fetch(new URL("/discovery/resources?limit=100", facilitatorUrl));
    if (response.ok) {
      const body = asRecord(await response.json());
      const items = (body.items ?? body.resources) as unknown;
      if (Array.isArray(items) && expected(items as Record<string, any>[])) {
        return items as Record<string, any>[];
      }
    }
    await pause(500);
  }
  throw new Error("Timed out waiting for Bazaar fixture listings");
};

const main = async (): Promise<void> => {
  await assertLoopbackPortAvailable(8404);
  await assertLoopbackPortAvailable(8405);
  const keyStats = await lstat(keysPath);
  if (keyStats.isSymbolicLink() || (keyStats.mode & 0o777) !== 0o600) {
    throw new Error("The testnet key file must be a regular 0600 file");
  }
  const entries = parseEnvFile(await readFile(keysPath, "utf8"));
  const buyerSecret = required(entries, "CLIENT_STELLAR_PRIVATE_KEY");
  const sellerPayTo = required(entries, "SERVER_STELLAR_ADDRESS");
  const asset = required(entries, "PLAY_SAC_CONTRACT");
  const facilitatorUrl = process.env.FACILITATOR_URL ?? "http://127.0.0.1:8402";
  const { kit } = await loadStellarDependencies();
  const selectedNetwork = kit.NETWORKS.testnet;
  const signer = kit.StellarSigner.fromSecret(buyerSecret, {
    rpc: new kit.StellarRpc(selectedNetwork.rpcUrl),
  });
  const smallSeller = await startSeller({
    port: 8404,
    payTo: sellerPayTo,
    asset,
    price: "0.0001",
    facilitatorUrl,
  });
  const expensiveSeller = await startSeller({
    port: 8405,
    payTo: sellerPayTo,
    asset,
    price: "0.0002",
    facilitatorUrl,
  });
  let rpc: StdioJsonRpc | undefined;

  try {
    const smallPaidUrl = new URL("/convert?from=USD&to=CRC", smallSeller.url).toString();
    const expensivePaidUrl = new URL("/convert?from=USD&to=CRC", expensiveSeller.url).toString();
    const mcpSeedUrl = new URL("/convert?from=USD&to=EUR", smallSeller.url).toString();
    await bootstrapPayment({
      kit,
      signer,
      url: smallPaidUrl,
      sellerOrigin: smallSeller.url,
      payTo: sellerPayTo,
      asset,
      fetchLike: createExtensionForwardingFetch(kit, fetch),
    });
    await bootstrapPayment({
      kit,
      signer,
      url: expensivePaidUrl,
      sellerOrigin: expensiveSeller.url,
      payTo: sellerPayTo,
      asset,
      fetchLike: createExtensionForwardingFetch(kit, fetch),
    });
    await bootstrapPayment({
      kit,
      signer,
      url: mcpSeedUrl,
      sellerOrigin: smallSeller.url,
      payTo: sellerPayTo,
      asset,
      fetchLike: mcpCatalogFetch(kit, fetch, "fixture_quote_asset"),
    });

    const smallResource = new URL("/convert", smallSeller.url).toString();
    const expensiveResource = new URL("/convert", expensiveSeller.url).toString();
    await waitForListings(facilitatorUrl, (items) =>
      items.some((item) => item.resource === smallResource && item.type === "http") &&
      items.some((item) => item.resource === expensiveResource && item.type === "http") &&
      items.some((item) => item.resource === smallResource && item.type === "mcp"),
    );

    const child = spawn(process.execPath, [resolve(repositoryRoot, "mcp", "dist", "main.js")], {
      cwd: repositoryRoot,
      env: {
        ...childEnvironment(),
        MCP_TRANSPORT: "stdio",
        BAZAAR_BASE_URL: facilitatorUrl,
        STELLAR_NETWORK: network,
        STELLAR_TESTNET_SECRET: buyerSecret,
        X402_MAX_PAYMENT_UNITS: "1000",
        X402_WINDOW_CAP_UNITS: "3000",
        X402_WINDOW_SECONDS: "3600",
        X402_AUTO_APPROVE_MAX_UNITS: "1000",
        X402_ALLOW_PRIVATE_RESOURCE_HOSTS: "127.0.0.1",
        MCP_REQUEST_TIMEOUT_MS: "60000",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    rpc = new StdioJsonRpc(child);
    await rpc.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-flow", version: "0.0.0" },
    });
    rpc.notify("notifications/initialized");
    const listed = await rpc.request("tools/list");
    const toolNames = (listed.tools as Array<{ name: string }>).map(({ name }) => name);
    assertCondition(
      JSON.stringify(toolNames) === JSON.stringify([
        "bazaar_search",
        "bazaar_list_resources",
        "x402_quote",
        "bazaar_call",
        "x402_budget_status",
      ]),
      "stdio tools/list did not contain the full tool set",
    );

    const catalog = structured(await callTool(rpc, "bazaar_list_resources", { limit: 100, offset: 0 }));
    const listings = catalog.listings as Record<string, any>[];
    const expensive = listings.find((item) => item.resource === expensiveResource && item.type === "http");
    const mcp = listings.find((item) =>
      item.resource === smallResource && item.type === "mcp" &&
      item.connection?.toolName === "fixture_quote_asset");
    assertCondition(expensive?.listingRef !== undefined, "Missing expensive HTTP fixture reference");
    assertCondition(mcp?.listingRef !== undefined, "Missing MCP fixture reference");

    const overCap = structured(await callTool(rpc, "bazaar_call", {
      listing: expensive.listingRef,
      input: { queryParams: { from: "USD", to: "CRC" } },
    }));
    assertCondition(overCap.code === "POL-MAX", "Expected the deliberate over-cap refusal");
    process.stdout.write("refusal=POL-MAX\n");

    const mcpRefusal = structured(await callTool(rpc, "bazaar_call", {
      listing: mcp.listingRef,
      input: {},
    }));
    assertCondition(
      mcpRefusal.code === "BZR-TYPE-UNSUPPORTED",
      "Expected the deliberate MCP-type refusal",
    );
    process.stdout.write("refusal=BZR-TYPE-UNSUPPORTED\n");

    const search = structured(await callTool(rpc, "bazaar_search", {
      query: "deterministic fx",
      network,
      type: "http",
      limit: 10,
    }));
    const selected = (search.listings as Record<string, any>[]).find((item) =>
      item.resource === smallResource && item.type === "http");
    assertCondition(selected?.listingRef !== undefined, "Search did not return the f02 seller listing");
    const callerInput = { queryParams: { from: "USD", to: "CRC" } };
    const quote = structured(await callTool(rpc, "x402_quote", {
      listing: selected.listingRef,
      input: callerInput,
    }));
    assertCondition(quote.outcome === "intent", "Quote did not return an intent");
    assertCondition(quote.intent?.amountUnits === "1000", "Quote amount did not match PLAY price");
    assertCondition(/^[0-9a-f]{64}$/u.test(String(quote.intentHash)), "Quote had no intentHash");

    const paidToolResult = await callTool(rpc, "bazaar_call", {
      listing: selected.listingRef,
      input: callerInput,
    });
    const paid = structured(paidToolResult);
    const settleTx = String(paid.settlement?.transaction ?? "");
    const remote = Array.isArray(paidToolResult.content)
      ? paidToolResult.content.find((content: any) => content?.type === "resource")
      : undefined;
    assertCondition(paid.outcome === "paid", "bazaar_call did not report a paid outcome");
    assertCondition(/^[0-9a-f]{64}$/u.test(settleTx), "bazaar_call returned no settle hash");
    assertCondition(
      typeof remote?.resource?.text === "string" && remote.resource.text.includes('"rate"'),
      "bazaar_call returned no paid response body",
    );
    await recordMcpEvidence(settleTx);
    process.stdout.write(`settle_tx=${settleTx}\n`);
  } finally {
    await rpc?.close();
    await Promise.all([smallSeller.close(), expensiveSeller.close()]);
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write(
      "MCP PLAY flow failed; inspect local services and testnet prerequisites without printing key material.\n",
    );
    process.exitCode = 1;
  });
}

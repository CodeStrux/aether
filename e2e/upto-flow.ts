import { appendFile, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const e2eDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(e2eDirectory, "..");
const keysPath = resolve(e2eDirectory, ".testnet-keys.env");
const evidencePath = resolve(repositoryRoot, "docs", "evidence.md");
const resolveFacilitatorDependency = createRequire(
  resolve(repositoryRoot, "facilitator", "package.json"),
).resolve;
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

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const pause = (milliseconds: number): Promise<void> => new Promise((resolvePause) => {
  setTimeout(resolvePause, milliseconds);
});

const atomicUnits = (value: string): bigint => {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,7}))?$/u.exec(value);
  if (!match) throw new Error("Horizon returned an invalid PLAY balance");
  return BigInt(match[1]) * 10_000_000n + BigInt((match[2] ?? "").padEnd(7, "0"));
};

const withTrailingSlash = (value: string): URL => {
  const url = new URL(value);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/`;
  return url;
};

const accountPlayBalance = async (
  horizonUrl: string,
  address: string,
  issuer: string,
): Promise<bigint> => {
  const response = await fetch(
    new URL(`accounts/${encodeURIComponent(address)}`, withTrailingSlash(horizonUrl)),
    { redirect: "error" },
  );
  if (!response.ok) throw new Error(`Horizon account lookup returned HTTP ${response.status}`);
  const account = await response.json() as { balances?: Array<Record<string, unknown>> };
  const line = (account.balances ?? []).find((balance) =>
    balance.asset_code === "PLAY" && balance.asset_issuer === issuer,
  );
  return atomicUnits(typeof line?.balance === "string" ? line.balance : "0");
};

const accountSequence = async (horizonUrl: string, address: string): Promise<bigint> => {
  const response = await fetch(
    new URL(`accounts/${encodeURIComponent(address)}`, withTrailingSlash(horizonUrl)),
    { redirect: "error" },
  );
  if (!response.ok) throw new Error(`Horizon account lookup returned HTTP ${response.status}`);
  const account = await response.json() as { sequence?: unknown };
  if (typeof account.sequence !== "string" || !/^\d+$/u.test(account.sequence)) {
    throw new Error("Horizon returned an invalid account sequence");
  }
  return BigInt(account.sequence);
};

type HttpResult = Readonly<{ text: string; body: Record<string, any> }>;

const post = async (
  facilitatorUrl: string,
  path: "/verify" | "/settle",
  paymentPayload: unknown,
  paymentRequirements: unknown,
): Promise<HttpResult> => {
  const response = await fetch(new URL(path, facilitatorUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }),
  });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  const text = await response.text();
  const body = JSON.parse(text) as Record<string, any>;
  return { text, body };
};

export const recordUptoEvidence = async (
  transaction: string,
  payerDelta: bigint,
  payToDelta: bigint,
  targetPath = evidencePath,
  now = new Date(),
): Promise<void> => {
  if (!/^[0-9a-f]{64}$/iu.test(transaction) || payerDelta !== -37n || payToDelta !== 37n) {
    throw new Error("Cannot record upto evidence without the exact 37-unit proof");
  }
  const existing = await readFile(targetPath, "utf8");
  if (existing.includes(`upto-allowance | settled \`${transaction}\``)) return;
  await appendFile(
    targetPath,
    `${now.toISOString().slice(0, 10)} | stellar:testnet | upto-allowance | settled \`${transaction}\` | MAX=100 actual=37 payer_delta=-37 payTo_delta=+37\n`,
    "utf8",
  );
};

const main = async (): Promise<void> => {
  const entries = parseEnvFile(await readFile(keysPath, "utf8"));
  const payerSecret = required(entries, "CLIENT_STELLAR_PRIVATE_KEY");
  const payerAddress = required(entries, "CLIENT_STELLAR_ADDRESS");
  const payTo = required(entries, "SERVER_STELLAR_ADDRESS");
  const issuer = required(entries, "PLAY_ISSUER_ADDRESS");
  const asset = required(entries, "PLAY_SAC_CONTRACT");
  const expectedSpender = entries.STELLAR_TESTNET_UPTO_SPENDER_ADDRESS ??
    required(entries, "FACILITATOR_STELLAR_ADDRESS");
  const facilitatorUrl = process.env.FACILITATOR_URL ?? "http://127.0.0.1:8402";
  const rpcUrl = process.env.STELLAR_TESTNET_RPC_URL ?? "https://soroban-testnet.stellar.org";
  const horizonUrl = process.env.STELLAR_TESTNET_HORIZON_URL ?? "https://horizon-testnet.stellar.org";

  const [stellar, upto] = await Promise.all([
    import(pathToFileURL(resolveFacilitatorDependency("@stellar/stellar-sdk")).href),
    import(pathToFileURL(resolveFacilitatorDependency("@codestrux/upto-stellar/client")).href),
  ]);
  const payer = stellar.Keypair.fromSecret(payerSecret);
  assertCondition(payer.publicKey() === payerAddress, "Payer fixture address does not match its secret");
  const rpc = new stellar.rpc.Server(rpcUrl);

  const supportedResponse = await fetch(new URL("/supported", facilitatorUrl));
  if (!supportedResponse.ok) throw new Error("Facilitator /supported is unavailable");
  const supported = await supportedResponse.json() as any;
  const kind = (supported.kinds ?? []).find((candidate: any) =>
    candidate.scheme === "upto" && candidate.network === "stellar:testnet",
  );
  const spender = kind?.extra?.upto?.spender;
  assertCondition(typeof spender === "string", "Facilitator did not advertise an upto spender");
  assertCondition(spender === expectedSpender, "Advertised upto spender does not match the operator fixture");
  assertCondition(
    Array.isArray(supported.signers?.["stellar:*"]) && supported.signers["stellar:*"].includes(spender),
    "Advertised upto spender is absent from /supported.signers",
  );

  let nonce = BigInt(Date.now());
  const authorization = async (timing?: Readonly<{
    now: number;
    validAfter: number;
    deadline: number;
  }>) => {
    const wallNow = Math.floor(Date.now() / 1_000);
    const selected = timing ?? { now: wallNow, validAfter: wallNow - 2, deadline: wallNow + 60 };
    const requirements = {
      scheme: "upto" as const,
      network: "stellar:testnet" as const,
      amount: "100",
      asset,
      payTo,
      maxTimeoutSeconds: 90,
      extra: {
        areFeesSponsored: true as const,
        upto: {
          mode: "allowance" as const,
          spender,
          validAfter: selected.validAfter,
          deadline: selected.deadline,
        },
      },
    };
    const latest = await rpc.getLatestLedger();
    const paymentPayload = await upto.buildUptoAuthorization({
      requirements,
      supported: { spender, signers: supported.signers["stellar:*"] },
      payer: payerAddress,
      signer: payer,
      currentLedger: latest.sequence,
      nowSeconds: selected.now,
      nonce: nonce++,
    });
    return { requirements, paymentPayload };
  };

  // Negative and zero cases run before the successful capture because v1
  // intentionally leaves MAX-actual allowance until its short expiry.
  const overMaximum = await authorization();
  const overMaximumResponse = await post(
    facilitatorUrl,
    "/settle",
    overMaximum.paymentPayload,
    { ...overMaximum.requirements, amount: "150" },
  );
  assertCondition(
    overMaximumResponse.body.errorReason ===
      "invalid_upto_stellar_payload_settlement_exceeds_amount",
    "Over-MAX settlement was not rejected with the registered reason",
  );

  const wallNow = Math.floor(Date.now() / 1_000);
  const expired = await authorization({
    now: wallNow - 120,
    validAfter: wallNow - 125,
    deadline: wallNow - 60,
  });
  const expiredResponse = await post(
    facilitatorUrl,
    "/verify",
    expired.paymentPayload,
    expired.requirements,
  );
  assertCondition(
    expiredResponse.body.isValid === false &&
      expiredResponse.body.invalidReason === "invalid_upto_stellar_payload_authorization_deadline",
    "Expired authorization did not fail verification with the deadline reason",
  );

  const zero = await authorization();
  const zeroResponse = await post(
    facilitatorUrl,
    "/settle",
    zero.paymentPayload,
    { ...zero.requirements, amount: "0" },
  );
  assertCondition(
    zeroResponse.body.success === true &&
      zeroResponse.body.amount === "0" &&
      zeroResponse.body.transaction === "",
    "Zero settlement was not an on-chain-free success",
  );

  const beforePayer = await accountPlayBalance(horizonUrl, payerAddress, issuer);
  const beforePayTo = await accountPlayBalance(horizonUrl, payTo, issuer);
  const beforeSpenderSequence = await accountSequence(horizonUrl, spender);
  const live = await authorization();
  const verify = await post(facilitatorUrl, "/verify", live.paymentPayload, live.requirements);
  assertCondition(verify.body.isValid === true, "Valid upto authorization failed verification");
  const actualRequirements = { ...live.requirements, amount: "37" };
  const first = await post(facilitatorUrl, "/settle", live.paymentPayload, actualRequirements);
  assertCondition(
    first.body.success === true &&
      first.body.amount === "37" &&
      typeof first.body.transaction === "string" &&
      /^[0-9a-f]{64}$/u.test(first.body.transaction),
    "Valid upto settlement did not return a 37-unit transfer hash",
  );
  const horizonDeadline = Date.now() + 60_000;
  let payerDelta = 0n;
  let payToDelta = 0n;
  let spenderSequenceDelta = 0n;
  while (Date.now() < horizonDeadline) {
    const [afterPayer, afterPayTo, afterSpenderSequence] = await Promise.all([
      accountPlayBalance(horizonUrl, payerAddress, issuer),
      accountPlayBalance(horizonUrl, payTo, issuer),
      accountSequence(horizonUrl, spender),
    ]);
    payerDelta = afterPayer - beforePayer;
    payToDelta = afterPayTo - beforePayTo;
    spenderSequenceDelta = afterSpenderSequence - beforeSpenderSequence;
    if (payerDelta === -37n && payToDelta === 37n && spenderSequenceDelta === 2n) break;
    await pause(1_000);
  }
  assertCondition(payerDelta === -37n, "Payer PLAY delta was not -37 atomic units");
  assertCondition(payToDelta === 37n, "Recipient PLAY delta was not +37 atomic units");
  assertCondition(spenderSequenceDelta === 2n, "Initial settlement did not consume exactly two spender sequences");

  const sequenceBeforeDuplicate = await accountSequence(horizonUrl, spender);
  const duplicate = await post(facilitatorUrl, "/settle", live.paymentPayload, actualRequirements);
  assertCondition(duplicate.text === first.text, "Duplicate settle response was not byte-identical");
  await pause(6_000);
  assertCondition(
    await accountSequence(horizonUrl, spender) === sequenceBeforeDuplicate,
    "Duplicate settle submitted another spender transaction",
  );
  await recordUptoEvidence(first.body.transaction, payerDelta, payToDelta);

  process.stdout.write(`settle_tx=${first.body.transaction}\n`);
  process.stdout.write("settled_actual=37\n");
  process.stdout.write("payer_delta=-37\n");
  process.stdout.write("payTo_delta=37\n");
  process.stdout.write("duplicate_settle=recorded-response\n");
  process.stdout.write("over_max=invalid_upto_stellar_payload_settlement_exceeds_amount\n");
  process.stdout.write("expired=invalid_upto_stellar_payload_authorization_deadline\n");
  process.stdout.write("zero_settle=ok-no-tx\n");
  process.stdout.write("evidence=upto-allowance\n");
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    // Assertion messages here are static strings or public on-chain values; the
    // redaction boundary is key material, which never reaches an Error message.
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Upto PLAY flow failed: ${message}\n`);
    process.exitCode = 1;
  });
}

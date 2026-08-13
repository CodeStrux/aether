import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { horizonAccount, loadStellarDependencies } from "./stellar-testnet.ts";

const e2eDirectory = dirname(fileURLToPath(import.meta.url));
const keysPath = resolve(e2eDirectory, ".testnet-keys.env");
const playBalance = "100";
const stellarScale = 10_000_000n;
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

const writeEnvAtomically = async (entries: Record<string, string>): Promise<void> => {
  const content = `${Object.entries(entries).map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
  const temporaryPath = `${keysPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, keysPath);
  await chmod(keysPath, 0o600);
};

const classicBalance = (account: any, issuer: string): string => String(
  (account?.balances ?? []).find((balance: any) =>
    balance.asset_code === "PLAY" && balance.asset_issuer === issuer,
  )?.balance ?? "0",
);

const amountUnits = (value: string): bigint => {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,7}))?$/u.exec(value);
  if (!match) throw new Error("PLAY balance is not a valid Stellar amount");
  return BigInt(match[1]) * stellarScale + BigInt((match[2] ?? "").padEnd(7, "0"));
};

const formatAmount = (units: bigint): string => {
  const whole = units / stellarScale;
  const fraction = (units % stellarScale).toString().padStart(7, "0").replace(/0+$/u, "");
  return fraction === "" ? whole.toString() : `${whole}.${fraction}`;
};

/** Return only the PLAY deficit, making repeated setup runs balance-idempotent. */
export const playTopUpAmount = (
  current: string,
  target = playBalance,
): string | undefined => {
  const deficit = amountUnits(target) - amountUnits(current);
  return deficit > 0n ? formatAmount(deficit) : undefined;
};

const hasPlayTrustline = (account: any, issuer: string): boolean =>
  (account?.balances ?? []).some((balance: any) =>
    balance.asset_code === "PLAY" && balance.asset_issuer === issuer,
  );

const main = async (): Promise<void> => {
  if (!existsSync(keysPath)) {
    throw new Error("Run e2e/setup-testnet-accounts.ts before setting up PLAY");
  }
  await chmod(keysPath, 0o600);
  const entries = parseEnvFile(await readFile(keysPath, "utf8"));
  const clientSecret = entries.CLIENT_STELLAR_PRIVATE_KEY;
  const serverSecret = entries.SERVER_STELLAR_PRIVATE_KEY;
  if (!clientSecret || !serverSecret) {
    throw new Error("The testnet key file is missing seller or buyer credentials");
  }

  const { kit, stellar } = await loadStellarDependencies();
  const client = stellar.Keypair.fromSecret(clientSecret);
  const server = stellar.Keypair.fromSecret(serverSecret);
  const issuer = entries.PLAY_ISSUER_PRIVATE_KEY
    ? stellar.Keypair.fromSecret(entries.PLAY_ISSUER_PRIVATE_KEY)
    : stellar.Keypair.random();
  const network = kit.NETWORKS.testnet;
  for (const account of [client, server, issuer]) {
    if ((await horizonAccount(network.horizonUrl, account.publicKey())) === undefined) {
      await kit.fundWithFriendbot(account.publicKey());
    }
  }

  const asset = { code: "PLAY", issuer: issuer.publicKey() };
  for (const account of [client, server]) {
    const horizon = await horizonAccount(network.horizonUrl, account.publicKey());
    if (!hasPlayTrustline(horizon, issuer.publicKey())) {
      await kit.establishTrustline({ account, asset });
    }
  }

  const clientAccount = await horizonAccount(network.horizonUrl, client.publicKey());
  const topUp = playTopUpAmount(classicBalance(clientAccount, issuer.publicKey()));
  if (topUp !== undefined) {
    await kit.issueAssetTo({
      issuer,
      destination: client.publicKey(),
      asset,
      amount: topUp,
    });
  }

  const sac = entries.PLAY_SAC_CONTRACT ?? await kit.deploySacFor(asset, issuer, {
    rpc: new kit.StellarRpc(network.rpcUrl),
  });
  await writeEnvAtomically({
    ...entries,
    PLAY_ISSUER_PRIVATE_KEY: issuer.secret(),
    PLAY_ISSUER_ADDRESS: issuer.publicKey(),
    PLAY_SAC_CONTRACT: sac,
  });
  process.stdout.write("play_setup=ready\n");
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("PLAY setup failed; inspect local testnet prerequisites without printing key material.\n");
    process.exitCode = 1;
  });
}

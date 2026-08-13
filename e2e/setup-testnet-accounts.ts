import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  hasUsdcTrustline,
  horizonAccount,
  loadStellarDependencies,
  usdcBalance,
} from "./stellar-testnet.ts";

const e2eDirectory = dirname(fileURLToPath(import.meta.url));
const keysPath = resolve(e2eDirectory, ".testnet-keys.env");
const channelCount = 3;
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
  const parsed: Record<string, string> = {};
  for (const line of content.split(/\r?\n/u)) {
    if (line === "") continue;
    const match = /^([A-Z][A-Z0-9_]*)=([^\r\n]*)$/u.exec(line);
    if (!match || !allowedKeys.has(match[1])) {
      throw new Error(`Refusing malformed or unexpected entry in ${keysPath}`);
    }
    if (Object.hasOwn(parsed, match[1])) {
      throw new Error(`Refusing duplicate ${match[1]} in ${keysPath}`);
    }
    parsed[match[1]] = match[2];
  }
  return parsed;
};

const writeEnvAtomically = async (entries: Record<string, string>): Promise<void> => {
  const content = `${Object.entries(entries)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}\n`;
  const temporaryPath = `${keysPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, keysPath);
  await chmod(keysPath, 0o600);
};

const main = async (): Promise<void> => {
  const { kit, stellar } = await loadStellarDependencies();
  const network = kit.NETWORKS.testnet;
  const existing = existsSync(keysPath)
    ? parseEnvFile(await readFile(keysPath, "utf8"))
    : {};
  const fromSecret = (key: string): any => {
    const secret = existing[key];
    return secret ? stellar.Keypair.fromSecret(secret) : stellar.Keypair.random();
  };

  const client = fromSecret("CLIENT_STELLAR_PRIVATE_KEY");
  const server = fromSecret("SERVER_STELLAR_PRIVATE_KEY");
  const spare = fromSecret("SPARE_STELLAR_PRIVATE_KEY");
  const facilitator = fromSecret("FACILITATOR_STELLAR_PRIVATE_KEY");
  const fee = fromSecret("STELLAR_TESTNET_FEE_SECRET");
  const existingChannels = (existing.STELLAR_TESTNET_CHANNEL_SECRETS ?? "")
    .split(",")
    .filter(Boolean)
    .map((secret) => stellar.Keypair.fromSecret(secret));
  const channels = [
    ...existingChannels.slice(0, channelCount),
    ...Array.from(
      { length: Math.max(0, channelCount - existingChannels.length) },
      () => stellar.Keypair.random(),
    ),
  ];

  const accounts = [client, server, spare, facilitator, fee, ...channels];
  for (const account of accounts) {
    if ((await horizonAccount(network.horizonUrl, account.publicKey())) === undefined) {
      await kit.fundWithFriendbot(account.publicKey());
    }
  }

  for (const account of [client, server, spare]) {
    const horizon = await horizonAccount(network.horizonUrl, account.publicKey());
    if (!hasUsdcTrustline(horizon, network)) {
      await kit.establishTrustline({
        account,
        asset: { code: "USDC", issuer: network.usdcIssuer },
      });
    }
  }

  const entries = {
    ...existing,
    CLIENT_STELLAR_PRIVATE_KEY: client.secret(),
    CLIENT_STELLAR_ADDRESS: client.publicKey(),
    SERVER_STELLAR_PRIVATE_KEY: server.secret(),
    SERVER_STELLAR_ADDRESS: server.publicKey(),
    SPARE_STELLAR_PRIVATE_KEY: spare.secret(),
    SPARE_STELLAR_ADDRESS: spare.publicKey(),
    FACILITATOR_STELLAR_PRIVATE_KEY: facilitator.secret(),
    FACILITATOR_STELLAR_ADDRESS: facilitator.publicKey(),
    STELLAR_TESTNET_CHANNEL_SECRETS: channels.map((account) => account.secret()).join(","),
    STELLAR_TESTNET_CHANNEL_ADDRESSES: channels.map((account) => account.publicKey()).join(","),
    STELLAR_TESTNET_FEE_SECRET: fee.secret(),
    STELLAR_TESTNET_FEE_ADDRESS: fee.publicKey(),
    STELLAR_TESTNET_UPTO_SPENDER_SECRET: facilitator.secret(),
    STELLAR_TESTNET_UPTO_SPENDER_ADDRESS: facilitator.publicKey(),
  };
  await writeEnvAtomically(entries);

  const fundedClient = await horizonAccount(network.horizonUrl, client.publicKey());
  if (Number(usdcBalance(fundedClient, network)) <= 0) {
    console.error(client.publicKey());
    console.error("fund client USDC from the operator treasury, then re-run");
    process.exitCode = 2;
  }
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

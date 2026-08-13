#!/usr/bin/env node

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  MemoryWindowStore,
  StellarSigner,
  type PolicyConfig,
} from "x402-stellar-kit";

import { BazaarClient } from "./bazaar-client.js";
import { boundedFetch } from "./bounded-fetch.js";
import { loadConfig, type McpConfig } from "./config.js";
import { publicResourceFetch } from "./resource-fetch.js";
import { serveMcpHttp, serveMcpStdio } from "./server.js";
import type { ToolContext } from "./tools.js";

export function createToolContext(
  config: McpConfig,
  fetchLike: typeof globalThis.fetch = globalThis.fetch.bind(globalThis),
): ToolContext {
  const bazaar = new BazaarClient({
    baseUrl: config.bazaarBaseUrl,
    fetchLike,
    timeoutMs: config.requestTimeoutMs,
    maxResponseBytes: config.maxResponseBytes,
  });
  if (config.transport === "http") return Object.freeze({ bazaar });

  const payer = config.payer;
  if (payer === undefined) throw new TypeError("stdio posture requires payer configuration");
  const policy: PolicyConfig = Object.freeze({
    allowedNetworks: Object.freeze([payer.network]),
    originAllowlist: "DISABLED",
    payToAllowlist: "DISABLED",
    assetAllowlist: "DISABLED",
    maxPaymentUnits: payer.maxPaymentUnits,
    windowCapUnits: payer.windowCapUnits,
    windowSeconds: payer.windowSeconds,
    maxTimeoutSeconds: 60,
    autoApproveMaxUnits: payer.autoApproveMaxUnits,
  });
  const resourceFetch = boundedFetch(publicResourceFetch({
    allowedPrivateHosts: payer.allowedPrivateResourceHosts,
    maxRequestBytes: config.maxRequestBytes,
  }), {
    timeoutMs: config.requestTimeoutMs,
    maxResponseBytes: config.maxResponseBytes,
  });
  const signer = StellarSigner.fromSecret(payer.secret(), {
    ...(payer.rpcUrl === undefined ? {} : { rpcUrl: payer.rpcUrl }),
    fetchLike,
    timeoutMs: Math.min(config.requestTimeoutMs, 60_000),
  });
  return Object.freeze({
    bazaar,
    payer: Object.freeze({
      signer,
      policy,
      window: new MemoryWindowStore(payer.windowSeconds),
      fetchLike: resourceFetch,
      now: Date.now,
    }),
  });
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = loadConfig(env);
  const context = createToolContext(config);
  process.stderr.write(
    `[bazaar-mcp] starting transport=${config.transport}${
      config.transport === "http" ? ` port=${config.httpPort}` : ""
    }\n`,
  );
  if (config.transport === "stdio") {
    await serveMcpStdio(context);
    return;
  }
  serveMcpHttp({ context, config });
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  void main().catch((error: unknown) => {
    const name = error instanceof Error ? error.name : "unknown";
    process.stderr.write(`[bazaar-mcp] startup failed (${name})\n`);
    process.exitCode = 1;
  });
}

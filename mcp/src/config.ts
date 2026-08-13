import { isIP } from "node:net";

import { z } from "zod";

export type McpTransport = "stdio" | "http";
export type StellarNetwork = "stellar:testnet" | "stellar:pubnet";

export type PayerConfig = Readonly<{
  network: StellarNetwork;
  secret: () => string;
  toJSON: () => Record<string, unknown>;
  rpcUrl?: string;
  allowedPrivateResourceHosts: readonly string[];
  maxPaymentUnits: bigint;
  windowCapUnits: bigint;
  windowSeconds: number;
  autoApproveMaxUnits: bigint;
}>;

export type McpConfig = Readonly<{
  transport: McpTransport;
  bazaarBaseUrl: string;
  httpPort: number;
  httpHost: string;
  publicBaseUrl: string;
  requireToken: boolean;
  tokenHashes: readonly string[];
  rateLimitPerMinute: number;
  rateLimitWindowSeconds: number;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  maxRequestBytes: number;
  payer?: PayerConfig;
}>;

const CommonEnvSchema = z.object({
  MCP_TRANSPORT: z.enum(["stdio", "http"]).default("stdio"),
  BAZAAR_BASE_URL: z.string().default("http://127.0.0.1:8402"),
  BAZAAR_INSECURE_HTTP_HOSTS: z.string().optional(),
  MCP_HTTP_PORT: z.string().default("8403"),
  MCP_HTTP_HOST: z.string().default("127.0.0.1"),
  MCP_PUBLIC_BASE_URL: z.string().optional(),
  MCP_REQUIRE_TOKEN: z.enum(["true", "false"]).default("false"),
  MCP_TOKENS_SHA256: z.string().optional(),
  MCP_RATE_LIMIT_PER_MINUTE: z.string().default("120"),
  MCP_RATE_LIMIT_WINDOW_SECONDS: z.string().default("60"),
  MCP_REQUEST_TIMEOUT_MS: z.string().default("30000"),
  MCP_MAX_RESPONSE_BYTES: z.string().default("1048576"),
  MCP_MAX_REQUEST_BYTES: z.string().default("262144"),
}).passthrough();

const PayerEnvSchema = z.object({
  STELLAR_NETWORK: z.enum(["stellar:testnet", "stellar:pubnet"]).default("stellar:testnet"),
  STELLAR_TESTNET_SECRET: z.string().optional(),
  STELLAR_PUBNET_SECRET: z.string().optional(),
  STELLAR_TESTNET_RPC_URL: z.string().optional(),
  STELLAR_PUBNET_RPC_URL: z.string().optional(),
  X402_MAX_PAYMENT_UNITS: z.string().optional(),
  X402_WINDOW_CAP_UNITS: z.string().optional(),
  X402_WINDOW_SECONDS: z.string().optional(),
  X402_AUTO_APPROVE_MAX_UNITS: z.string().optional(),
  X402_ALLOW_PRIVATE_RESOURCE_HOSTS: z.string().optional(),
}).passthrough();

const secretPattern = /^S[A-Z2-7]{55}$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const hostnamePattern = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/u;

function safeInteger(name: string, value: string, minimum: number): number {
  if (!/^\d+$/u.test(value)) throw new TypeError(`${name} must be an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new TypeError(`${name} must be an integer of at least ${minimum}`);
  }
  return parsed;
}

function units(name: string, value: string | undefined, allowZero: boolean): bigint {
  if (value === undefined) throw new TypeError(`${name} is required in stdio posture`);
  if (!/^\d+$/u.test(value)) {
    throw new TypeError(`${name} must contain only decimal integer digits`);
  }
  const parsed = BigInt(value);
  if (allowZero ? parsed < 0n : parsed <= 0n) {
    throw new TypeError(`${name} must be ${allowZero ? "non-negative" : "positive"}`);
  }
  return parsed;
}

function insecureHosts(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === "") return Object.freeze([]);
  const result: string[] = [];
  for (const part of value.split(",")) {
    const hostname = part.trim().toLowerCase();
    if (!hostnamePattern.test(hostname) || hostname.includes("..")) {
      throw new TypeError("BAZAAR_INSECURE_HTTP_HOSTS must contain exact DNS hostnames");
    }
    if (!result.includes(hostname)) result.push(hostname);
  }
  return Object.freeze(result);
}

function exactResourceHosts(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === "") return Object.freeze([]);
  const result: string[] = [];
  for (const part of value.split(",")) {
    const raw = part.trim().replace(/^\[|\]$/gu, "").toLowerCase().replace(/\.$/u, "");
    let hostname = raw;
    const version = isIP(raw);
    if (version !== 0) {
      const parsed = new URL(version === 6 ? `http://[${raw}]/` : `http://${raw}/`);
      hostname = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    } else if (!hostnamePattern.test(raw) || raw.includes("..")) {
      throw new TypeError(
        "X402_ALLOW_PRIVATE_RESOURCE_HOSTS must contain exact IP addresses or DNS hostnames",
      );
    }
    if (!result.includes(hostname)) result.push(hostname);
  }
  return Object.freeze(result);
}

function isLoopback(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/gu, "").toLowerCase().replace(/\.$/u, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  const version = isIP(normalized);
  if (version === 4) return normalized.split(".")[0] === "127";
  return version === 6 && normalized === "::1";
}

function bindHostname(value: string): string {
  const hostname = value.toLowerCase().replace(/\.$/u, "");
  if (
    isIP(hostname) === 0 &&
    (!hostnamePattern.test(hostname) || hostname.includes(".."))
  ) {
    throw new TypeError("MCP_HTTP_HOST must be an IP address or exact DNS hostname");
  }
  return hostname;
}

function serviceUrl(
  name: string,
  value: string,
  allowedInsecureHosts: readonly string[] = [],
): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${name} must be an absolute URL`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new TypeError(`${name} must not contain credentials`);
  }
  if (url.search !== "" || url.hash !== "") {
    throw new TypeError(`${name} must not contain a query or fragment`);
  }
  if (url.protocol !== "https:") {
    const insecureAllowed = url.protocol === "http:" && (
      isLoopback(url.hostname) || allowedInsecureHosts.includes(url.hostname.toLowerCase())
    );
    if (!insecureAllowed) {
      throw new TypeError(`${name} must use HTTPS unless its hostname is loopback or explicitly allowed`);
    }
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.toString();
}

function tokenHashes(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === "") return Object.freeze([]);
  const hashes: string[] = [];
  for (const part of value.split(",")) {
    const hash = part.trim().toLowerCase();
    if (!sha256Pattern.test(hash)) {
      throw new TypeError("MCP_TOKENS_SHA256 must be a comma-list of SHA-256 hex digests");
    }
    if (!hashes.includes(hash)) hashes.push(hash);
  }
  return Object.freeze(hashes);
}

function payerConfig(env: NodeJS.ProcessEnv): PayerConfig {
  const parsed = PayerEnvSchema.parse(env);
  const network = parsed.STELLAR_NETWORK;
  const secretName = network === "stellar:testnet"
    ? "STELLAR_TESTNET_SECRET"
    : "STELLAR_PUBNET_SECRET";
  const secretValue = network === "stellar:testnet"
    ? parsed.STELLAR_TESTNET_SECRET
    : parsed.STELLAR_PUBNET_SECRET;
  if (secretValue === undefined || !secretPattern.test(secretValue)) {
    throw new TypeError(`${secretName} must be a Stellar secret seed`);
  }

  const maxPaymentUnits = units(
    "X402_MAX_PAYMENT_UNITS",
    parsed.X402_MAX_PAYMENT_UNITS,
    false,
  );
  const windowCapUnits = units(
    "X402_WINDOW_CAP_UNITS",
    parsed.X402_WINDOW_CAP_UNITS,
    false,
  );
  const autoApproveMaxUnits = units(
    "X402_AUTO_APPROVE_MAX_UNITS",
    parsed.X402_AUTO_APPROVE_MAX_UNITS,
    true,
  );
  if (autoApproveMaxUnits > maxPaymentUnits) {
    throw new TypeError("X402_AUTO_APPROVE_MAX_UNITS must not exceed X402_MAX_PAYMENT_UNITS");
  }
  if (parsed.X402_WINDOW_SECONDS === undefined) {
    throw new TypeError("X402_WINDOW_SECONDS is required in stdio posture");
  }
  const windowSeconds = safeInteger(
    "X402_WINDOW_SECONDS",
    parsed.X402_WINDOW_SECONDS,
    1,
  );

  const configuredRpc = network === "stellar:testnet"
    ? parsed.STELLAR_TESTNET_RPC_URL
    : parsed.STELLAR_PUBNET_RPC_URL;
  if (network === "stellar:pubnet" && configuredRpc === undefined) {
    throw new TypeError("STELLAR_PUBNET_RPC_URL is required for stellar:pubnet");
  }
  const rpcUrl = configuredRpc === undefined
    ? undefined
    : serviceUrl(
      network === "stellar:testnet" ? "STELLAR_TESTNET_RPC_URL" : "STELLAR_PUBNET_RPC_URL",
      configuredRpc,
    );

  const publicPayerConfig = {
    network,
    ...(rpcUrl === undefined ? {} : { rpcUrl }),
    allowedPrivateResourceHosts: exactResourceHosts(
      parsed.X402_ALLOW_PRIVATE_RESOURCE_HOSTS,
    ),
    maxPaymentUnits: maxPaymentUnits.toString(),
    windowCapUnits: windowCapUnits.toString(),
    windowSeconds,
    autoApproveMaxUnits: autoApproveMaxUnits.toString(),
  };
  return Object.freeze({
    network,
    secret: () => secretValue,
    toJSON: () => publicPayerConfig,
    ...(rpcUrl === undefined ? {} : { rpcUrl }),
    allowedPrivateResourceHosts: publicPayerConfig.allowedPrivateResourceHosts,
    maxPaymentUnits,
    windowCapUnits,
    windowSeconds,
    autoApproveMaxUnits,
  });
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const parsed = CommonEnvSchema.parse(env);
  const allowInsecure = insecureHosts(parsed.BAZAAR_INSECURE_HTTP_HOSTS);
  const hashes = tokenHashes(parsed.MCP_TOKENS_SHA256);
  const requireToken = parsed.MCP_REQUIRE_TOKEN === "true";
  if (requireToken && hashes.length === 0) {
    throw new TypeError("MCP_TOKENS_SHA256 is required when MCP_REQUIRE_TOKEN=true");
  }

  const httpPort = safeInteger("MCP_HTTP_PORT", parsed.MCP_HTTP_PORT, 1);
  const httpHost = bindHostname(parsed.MCP_HTTP_HOST);
  if (
    parsed.MCP_TRANSPORT === "http" &&
    !isLoopback(httpHost) &&
    parsed.MCP_PUBLIC_BASE_URL === undefined
  ) {
    throw new TypeError("MCP_PUBLIC_BASE_URL is required when MCP_HTTP_HOST is non-loopback");
  }
  const publicBaseUrl = serviceUrl(
    "MCP_PUBLIC_BASE_URL",
    parsed.MCP_PUBLIC_BASE_URL ?? `http://127.0.0.1:${httpPort}`,
  );

  const config: McpConfig = {
    transport: parsed.MCP_TRANSPORT,
    bazaarBaseUrl: serviceUrl("BAZAAR_BASE_URL", parsed.BAZAAR_BASE_URL, allowInsecure),
    httpPort,
    httpHost,
    publicBaseUrl,
    requireToken,
    tokenHashes: hashes,
    rateLimitPerMinute: safeInteger(
      "MCP_RATE_LIMIT_PER_MINUTE",
      parsed.MCP_RATE_LIMIT_PER_MINUTE,
      1,
    ),
    rateLimitWindowSeconds: safeInteger(
      "MCP_RATE_LIMIT_WINDOW_SECONDS",
      parsed.MCP_RATE_LIMIT_WINDOW_SECONDS,
      1,
    ),
    requestTimeoutMs: safeInteger("MCP_REQUEST_TIMEOUT_MS", parsed.MCP_REQUEST_TIMEOUT_MS, 1),
    maxResponseBytes: safeInteger("MCP_MAX_RESPONSE_BYTES", parsed.MCP_MAX_RESPONSE_BYTES, 1),
    maxRequestBytes: safeInteger("MCP_MAX_REQUEST_BYTES", parsed.MCP_MAX_REQUEST_BYTES, 1),
    ...(parsed.MCP_TRANSPORT === "stdio" ? { payer: payerConfig(env) } : {}),
  };
  return Object.freeze(config);
}

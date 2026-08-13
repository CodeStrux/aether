import { z } from "zod";

const networkNames = ["testnet", "pubnet"] as const;
type NetworkName = (typeof networkNames)[number];

export type NetworkConfig = Readonly<{
  network: `stellar:${NetworkName}`;
  rpcUrl: string;
  horizonUrl: string;
  channelSecrets: readonly string[];
  feeSecret?: string;
  uptoSpenderSecret?: string;
  requireApiKey: boolean;
}>;

export type AppConfig = Readonly<{
  networks: Partial<Record<NetworkName, NetworkConfig>>;
  uptoEnabledNetworks: readonly NetworkName[];
  kitBindingMode: "off" | "observe" | "enforce";
  databaseUrl: string;
  port: number;
  settleLockTimeoutMs: number;
  idempotencySweepMs: number;
  staleSubmittingMs: number;
  bazaarIngestBudgetMs: number;
  bazaarSearchArrayKey: "resources" | "items" | "both";
  searchRerank: SearchRerankConfig;
}>;

export type SearchRerankConfig =
  | Readonly<{ provider: "off" }>
  | Readonly<{
    provider: "openrouter";
    apiKey: string;
    model: string;
    timeoutMs: number;
    backfillTimeoutMs: number;
    minQueryWords: number;
  }>;

export class ConfigError extends Error {
  constructor(variable: string) {
    super(`Invalid configuration: ${variable}`);
    this.name = "ConfigError";
  }
}

const secretKey = /^S[A-Z2-7]{55}$/;
const asBoolean = z.enum(["true", "false"]).transform((value) => value === "true");
const numberVariable = (fallback: number, minimum: number, maximum?: number) => {
  const schema = z.coerce.number().int().min(minimum);
  return (maximum === undefined ? schema : schema.max(maximum)).default(fallback);
};

/** Remove values that must never be placed into logs or startup diagnostics. */
export function redactSecrets(value: string): string {
  return value
    .replace(
      /(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s/]+@/gi,
      "$1[REDACTED]@",
    )
    .replace(/\bS[A-Z2-7]{8,}\b/g, "[REDACTED]");
}

function commaList(value: string | undefined, variable: string): string[] {
  const values = (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!values.length || values.some((item) => !secretKey.test(item))) {
    throw new ConfigError(variable);
  }
  if (new Set(values).size !== values.length) throw new ConfigError(variable);
  return values;
}

function parseVariable<T>(schema: z.ZodType<T>, value: unknown, variable: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ConfigError(variable);
  return parsed.data;
}

function publicEndpoint(value: string | undefined, variable: string): string {
  const parsed = parseVariable(z.url(), value, variable);
  const url = new URL(parsed);
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback = hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "::1" ||
    /^127(?:\.\d{1,3}){3}$/u.test(hostname);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    (url.protocol === "http:" && !loopback) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) throw new ConfigError(variable);
  return parsed;
}

function networkConfig(
  name: NetworkName,
  env: Record<string, string | undefined>,
  uptoEnabled: boolean,
): NetworkConfig {
  const prefix = `STELLAR_${name.toUpperCase()}`;
  const rpcDefault = name === "testnet" ? "https://soroban-testnet.stellar.org" : undefined;
  const horizonDefault =
    name === "testnet" ? "https://horizon-testnet.stellar.org" : "https://horizon.stellar.org";
  const rpcUrl = env[`${prefix}_RPC_URL`] ?? rpcDefault;
  if (!rpcUrl) throw new ConfigError(`${prefix}_RPC_URL`);

  const rawFeeSecret = env[`${prefix}_FEE_SECRET`];
  const feeSecret = rawFeeSecret === "" ? undefined : rawFeeSecret;
  if (feeSecret !== undefined && !secretKey.test(feeSecret)) {
    throw new ConfigError(`${prefix}_FEE_SECRET`);
  }
  const channelSecrets = commaList(env[`${prefix}_CHANNEL_SECRETS`], `${prefix}_CHANNEL_SECRETS`);
  const uptoSpenderSecret = uptoEnabled
    ? env[`${prefix}_UPTO_SPENDER_SECRET`]
    : undefined;
  if (
    uptoEnabled &&
    (
      uptoSpenderSecret === undefined ||
      !secretKey.test(uptoSpenderSecret) ||
      channelSecrets.includes(uptoSpenderSecret) ||
      uptoSpenderSecret === feeSecret
    )
  ) throw new ConfigError(`${prefix}_UPTO_SPENDER_SECRET`);
  return Object.freeze({
    network: `stellar:${name}`,
    rpcUrl: publicEndpoint(rpcUrl, `${prefix}_RPC_URL`),
    horizonUrl: publicEndpoint(
      env[`${prefix}_HORIZON_URL`] ?? horizonDefault,
      `${prefix}_HORIZON_URL`,
    ),
    channelSecrets: Object.freeze(channelSecrets),
    feeSecret,
    ...(uptoSpenderSecret === undefined ? {} : { uptoSpenderSecret }),
    requireApiKey: parseVariable(
      asBoolean.default(name === "pubnet"),
      env[`${name.toUpperCase()}_REQUIRE_API_KEY`],
      `${name.toUpperCase()}_REQUIRE_API_KEY`,
    ),
  });
}

export function parseSearchRerankConfig(
  env: Record<string, string | undefined> = process.env,
): SearchRerankConfig {
  const provider = parseVariable(
    z.enum(["off", "openrouter"]).default("off"),
    env.SEARCH_RERANK,
    "SEARCH_RERANK",
  );
  if (provider === "off") return Object.freeze({ provider: "off" });
  const apiKey = parseVariable(
    z.string().min(1).max(1_024).refine((value) => value.trim() === value),
    env.OPENROUTER_API_KEY,
    "OPENROUTER_API_KEY",
  );
  const model = parseVariable(
    z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u),
    env.SEARCH_RERANK_MODEL,
    "SEARCH_RERANK_MODEL",
  );
  return Object.freeze({
    provider,
    apiKey,
    model,
    timeoutMs: parseVariable(
      numberVariable(800, 1, 30_000),
      env.SEARCH_RERANK_TIMEOUT_MS,
      "SEARCH_RERANK_TIMEOUT_MS",
    ),
    backfillTimeoutMs: parseVariable(
      numberVariable(30_000, 1, 300_000),
      env.SEARCH_RERANK_BACKFILL_TIMEOUT_MS,
      "SEARCH_RERANK_BACKFILL_TIMEOUT_MS",
    ),
    // 4 is measured, not assumed: below it the lexical signal is sharp and semantic
    // similarity promotes generic listings over the specific named one. See eval/README.md.
    minQueryWords: parseVariable(
      numberVariable(4, 0, 64),
      env.SEARCH_RERANK_MIN_QUERY_WORDS,
      "SEARCH_RERANK_MIN_QUERY_WORDS",
    ),
  });
}

/** Parse process environment once at startup, without ever echoing values in failures. */
export function parseConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const selected = parseVariable(
    z
      .string()
      .default("testnet")
      .transform((value) => value.split(",").map((item) => item.trim()).filter(Boolean))
      .refine(
        (values) => values.length > 0 && values.every((value) => networkNames.includes(value as NetworkName)),
      ),
    env.FACILITATOR_NETWORKS,
    "FACILITATOR_NETWORKS",
  ) as NetworkName[];
  if (new Set(selected).size !== selected.length) throw new ConfigError("FACILITATOR_NETWORKS");

  const uptoEnabledNetworks = parseVariable(
    z.string().default("").transform((value) =>
      value.split(",").map((item) => item.trim()).filter(Boolean),
    ).refine((values) => values.every((value) => networkNames.includes(value as NetworkName))),
    env.UPTO_ENABLED_NETWORKS,
    "UPTO_ENABLED_NETWORKS",
  ) as NetworkName[];
  if (
    new Set(uptoEnabledNetworks).size !== uptoEnabledNetworks.length ||
    uptoEnabledNetworks.some((name) => !selected.includes(name))
  ) throw new ConfigError("UPTO_ENABLED_NETWORKS");

  const databaseUrl = parseVariable(z.url(), env.DATABASE_URL, "DATABASE_URL");
  if (!/^postgres(?:ql)?:/i.test(databaseUrl)) throw new ConfigError("DATABASE_URL");

  const networks: Partial<Record<NetworkName, NetworkConfig>> = {};
  for (const name of selected) {
    networks[name] = networkConfig(name, env, uptoEnabledNetworks.includes(name));
  }

  return Object.freeze({
    networks: Object.freeze(networks),
    uptoEnabledNetworks: Object.freeze(uptoEnabledNetworks),
    kitBindingMode: parseVariable(
      z.enum(["off", "observe", "enforce"]).default("observe"),
      env.KIT_BINDING_MODE,
      "KIT_BINDING_MODE",
    ),
    databaseUrl,
    port: parseVariable(numberVariable(8402, 1, 65_535), env.PORT, "PORT"),
    settleLockTimeoutMs: parseVariable(
      numberVariable(65_000, 1),
      env.SETTLE_LOCK_TIMEOUT_MS,
      "SETTLE_LOCK_TIMEOUT_MS",
    ),
    idempotencySweepMs: parseVariable(
      numberVariable(env.NODE_ENV === "test" ? 0 : 5_000, 0),
      env.IDEMPOTENCY_SWEEP_MS,
      "IDEMPOTENCY_SWEEP_MS",
    ),
    staleSubmittingMs: parseVariable(
      numberVariable(300_000, 1),
      env.STALE_SUBMITTING_MS,
      "STALE_SUBMITTING_MS",
    ),
    bazaarIngestBudgetMs: parseVariable(
      numberVariable(250, 1, 5_000),
      env.BAZAAR_INGEST_BUDGET_MS,
      "BAZAAR_INGEST_BUDGET_MS",
    ),
    bazaarSearchArrayKey: parseVariable(
      z.enum(["resources", "items", "both"]).default("both"),
      env.BAZAAR_SEARCH_ARRAY_KEY,
      "BAZAAR_SEARCH_ARRAY_KEY",
    ),
    searchRerank: parseSearchRerankConfig(env),
  });
}

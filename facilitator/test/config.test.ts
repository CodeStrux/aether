import { describe, expect, it } from "vitest";

import { ConfigError, parseConfig, redactSecrets } from "../src/config.js";

const secret = `S${"A".repeat(55)}`;
const spenderSecret = `S${"B".repeat(55)}`;

describe("parseConfig", () => {
  it("uses safe testnet defaults while keeping each network configuration isolated", () => {
    const config = parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
    });

    expect(config.networks).toEqual({
      testnet: {
        network: "stellar:testnet",
        rpcUrl: "https://soroban-testnet.stellar.org",
        horizonUrl: "https://horizon-testnet.stellar.org",
        channelSecrets: [secret],
        feeSecret: undefined,
        requireApiKey: false,
      },
    });
    expect(config.networks.testnet).not.toBe(config.networks);
    expect(config.kitBindingMode).toBe("observe");
    expect(config.port).toBe(8402);
    expect(config.settleLockTimeoutMs).toBe(65_000);
    expect(config.idempotencySweepMs).toBe(5_000);
    expect(config.bazaarIngestBudgetMs).toBe(250);
    expect(config.bazaarSearchArrayKey).toBe("both");
    expect(config.searchRerank).toEqual({ provider: "off" });
  });

  it("enables OpenRouter reranking only with an explicit key and model", () => {
    const config = parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      SEARCH_RERANK: "openrouter",
      OPENROUTER_API_KEY: "openrouter-key",
      SEARCH_RERANK_MODEL: "vendor/embedding-model",
      SEARCH_RERANK_TIMEOUT_MS: "1200",
    });

    expect(config.searchRerank).toEqual({
      provider: "openrouter",
      apiKey: "openrouter-key",
      model: "vendor/embedding-model",
      timeoutMs: 1_200,
      backfillTimeoutMs: 30_000,
      minQueryWords: 4,
    });
  });

  it("lets an operator disable the measured query-length gate explicitly", () => {
    const config = parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      SEARCH_RERANK: "openrouter",
      OPENROUTER_API_KEY: "openrouter-key",
      SEARCH_RERANK_MODEL: "vendor/embedding-model",
      SEARCH_RERANK_MIN_QUERY_WORDS: "0",
    });

    expect(config.searchRerank).toMatchObject({ minQueryWords: 0 });
  });

  it("gives the cold bulk backfill its own deadline, far above the per-request budget", () => {
    const config = parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      SEARCH_RERANK: "openrouter",
      OPENROUTER_API_KEY: "openrouter-key",
      SEARCH_RERANK_MODEL: "vendor/embedding-model",
      SEARCH_RERANK_BACKFILL_TIMEOUT_MS: "120000",
      SEARCH_RERANK_MIN_QUERY_WORDS: "5",
    });

    expect(config.searchRerank).toEqual({
      provider: "openrouter",
      apiKey: "openrouter-key",
      model: "vendor/embedding-model",
      timeoutMs: 800,
      backfillTimeoutMs: 120_000,
      minQueryWords: 5,
    });
  });

  it.each([
    ["OPENROUTER_API_KEY", undefined],
    ["SEARCH_RERANK_MODEL", undefined],
    ["SEARCH_RERANK_TIMEOUT_MS", "0"],
    ["SEARCH_RERANK_BACKFILL_TIMEOUT_MS", "0"],
    ["SEARCH_RERANK_BACKFILL_TIMEOUT_MS", "300001"],
    ["SEARCH_RERANK_MIN_QUERY_WORDS", "-1"],
    ["SEARCH_RERANK_MIN_QUERY_WORDS", "65"],
  ])("rejects an invalid OpenRouter setting: %s=%s", (variable, value) => {
    const env: Record<string, string | undefined> = {
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      SEARCH_RERANK: "openrouter",
      OPENROUTER_API_KEY: "openrouter-key",
      SEARCH_RERANK_MODEL: "vendor/embedding-model",
      ...(value === undefined ? {} : { [variable]: value }),
    };
    if (value === undefined) delete env[variable];

    expect(() => parseConfig(env)).toThrow(new ConfigError(variable));
  });

  it("disables the idempotency sweeper by default only in tests", () => {
    const config = parseConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
    });

    expect(config.idempotencySweepMs).toBe(0);
  });

  it("treats Compose's empty optional fee secret as absent", () => {
    const config = parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      STELLAR_TESTNET_FEE_SECRET: "",
    });
    expect(config.networks.testnet?.feeSecret).toBeUndefined();
  });

  it("keeps upto disabled by default and enables only explicitly selected networks", () => {
    const disabled = parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
    });
    expect(disabled.uptoEnabledNetworks).toEqual([]);
    expect(disabled.networks.testnet?.uptoSpenderSecret).toBeUndefined();

    const enabled = parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      UPTO_ENABLED_NETWORKS: "testnet",
      STELLAR_TESTNET_UPTO_SPENDER_SECRET: spenderSecret,
    });
    expect(enabled.uptoEnabledNetworks).toEqual(["testnet"]);
    expect(enabled.networks.testnet?.uptoSpenderSecret).toBe(spenderSecret);
  });

  it.each([
    ["missing spender", undefined, "STELLAR_TESTNET_UPTO_SPENDER_SECRET"],
    ["invalid spender", "not-a-secret", "STELLAR_TESTNET_UPTO_SPENDER_SECRET"],
    ["spender reused as a channel", secret, "STELLAR_TESTNET_UPTO_SPENDER_SECRET"],
  ])("rejects %s when upto testnet is enabled", (_label, uptoSecret, variable) => {
    expect(() => parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      UPTO_ENABLED_NETWORKS: "testnet",
      ...(uptoSecret === undefined ? {} : { STELLAR_TESTNET_UPTO_SPENDER_SECRET: uptoSecret }),
    })).toThrow(new ConfigError(variable));
  });

  it("rejects enabling upto for a network the facilitator does not serve", () => {
    expect(() => parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      UPTO_ENABLED_NETWORKS: "pubnet",
      STELLAR_PUBNET_UPTO_SPENDER_SECRET: spenderSecret,
    })).toThrow(new ConfigError("UPTO_ENABLED_NETWORKS"));
  });

  it.each([
    ["BAZAAR_INGEST_BUDGET_MS", "0"],
    ["BAZAAR_INGEST_BUDGET_MS", "5001"],
    ["BAZAAR_SEARCH_ARRAY_KEY", "legacy"],
  ])("rejects invalid Bazaar configuration %s", (variable, value) => {
    expect(() => parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      [variable]: value,
    })).toThrow(new ConfigError(variable));
  });

  it.each([
    ["STELLAR_TESTNET_RPC_URL", "https://user:secret@rpc.example"],
    ["STELLAR_TESTNET_RPC_URL", "https://rpc.example?apiKey=secret"],
    ["STELLAR_TESTNET_HORIZON_URL", "ftp://horizon.example"],
  ])("rejects secret-bearing or non-HTTP endpoint %s", (variable, value) => {
    expect(() => parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      [variable]: value,
    })).toThrow(new ConfigError(variable));
  });

  it("rejects plaintext remote RPC and Horizon endpoints but allows loopback HTTP", () => {
    expect(() => parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      STELLAR_TESTNET_RPC_URL: "http://rpc.example",
    })).toThrow(new ConfigError("STELLAR_TESTNET_RPC_URL"));

    const config = parseConfig({
      DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
      STELLAR_TESTNET_CHANNEL_SECRETS: secret,
      STELLAR_TESTNET_RPC_URL: "http://127.0.0.1:8000",
      STELLAR_TESTNET_HORIZON_URL: "http://localhost:8001",
    });
    expect(config.networks.testnet?.rpcUrl).toBe("http://127.0.0.1:8000");
    expect(config.networks.testnet?.horizonUrl).toBe("http://localhost:8001");
  });

  it("fails with the variable name, but never the raw secret, when pubnet RPC is absent", () => {
    expect(() =>
      parseConfig({
        DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
        FACILITATOR_NETWORKS: "pubnet",
        STELLAR_PUBNET_CHANNEL_SECRETS: secret,
      }),
    ).toThrow(ConfigError);

    try {
      parseConfig({
        DATABASE_URL: "postgres://facilitator:password@localhost/facilitator",
        FACILITATOR_NETWORKS: "pubnet",
        STELLAR_PUBNET_CHANNEL_SECRETS: secret,
      });
    } catch (error) {
      expect(String(error)).toContain("STELLAR_PUBNET_RPC_URL");
      expect(String(error)).not.toContain(secret);
      expect(String(error)).not.toContain("password");
    }
  });
});

describe("redactSecrets", () => {
  it("removes Stellar secrets and database passwords from diagnostics", () => {
    const diagnostic = redactSecrets(
      `failed ${secret} postgres://facilitator:password@localhost/facilitator`,
    );

    expect(diagnostic).not.toContain(secret);
    expect(diagnostic).not.toContain("password");
    expect(diagnostic).toContain("[REDACTED]");
  });
});

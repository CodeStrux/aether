import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";

const testnetSecret = `S${"A".repeat(55)}`;

const stdioEnv = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  STELLAR_TESTNET_SECRET: testnetSecret,
  X402_MAX_PAYMENT_UNITS: "1000",
  X402_WINDOW_CAP_UNITS: "5000",
  X402_WINDOW_SECONDS: "3600",
  X402_AUTO_APPROVE_MAX_UNITS: "100",
  ...overrides,
});

describe("loadConfig", () => {
  it("defaults to a loopback stdio server with explicit payer caps", () => {
    const config = loadConfig(stdioEnv());

    expect(config).toMatchObject({
      transport: "stdio",
      bazaarBaseUrl: "http://127.0.0.1:8402/",
      httpPort: 8403,
      httpHost: "127.0.0.1",
      publicBaseUrl: "http://127.0.0.1:8403/",
      requireToken: false,
      tokenHashes: [],
      rateLimitPerMinute: 120,
      rateLimitWindowSeconds: 60,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
      maxRequestBytes: 262_144,
      payer: {
        network: "stellar:testnet",
        allowedPrivateResourceHosts: [],
        maxPaymentUnits: 1_000n,
        windowCapUnits: 5_000n,
        windowSeconds: 3_600,
        autoApproveMaxUnits: 100n,
      },
    });
    expect(config.payer?.secret()).toBe(testnetSecret);
    expect(JSON.stringify(config)).not.toContain(testnetSecret);
  });

  it("accepts only exact private-resource host exceptions in stdio posture", () => {
    const config = loadConfig(stdioEnv({
      X402_ALLOW_PRIVATE_RESOURCE_HOSTS: "127.0.0.1, localhost,127.0.0.1",
    }));

    expect(config.payer?.allowedPrivateResourceHosts).toEqual(["127.0.0.1", "localhost"]);
    expect(() => loadConfig(stdioEnv({
      X402_ALLOW_PRIVATE_RESOURCE_HOSTS: "*.internal.example",
    }))).toThrow(/X402_ALLOW_PRIVATE_RESOURCE_HOSTS/u);
  });

  it("does not read or validate payer settings in hosted HTTP posture", () => {
    const config = loadConfig({
      MCP_TRANSPORT: "http",
      STELLAR_TESTNET_SECRET: "not-a-stellar-secret",
      X402_MAX_PAYMENT_UNITS: "not-a-number",
    });

    expect(config.transport).toBe("http");
    expect(config.payer).toBeUndefined();
  });

  it("requires HTTPS for a non-loopback Bazaar by default", () => {
    expect(() => loadConfig({
      MCP_TRANSPORT: "http",
      BAZAAR_BASE_URL: "http://catalog.example.test:8402",
    })).toThrow(/BAZAAR_BASE_URL must use HTTPS unless its hostname is loopback/u);
  });

  it("allows only an explicitly named cleartext Compose service", () => {
    const config = loadConfig({
      MCP_TRANSPORT: "http",
      BAZAAR_BASE_URL: "http://facilitator:8402",
      BAZAAR_INSECURE_HTTP_HOSTS: "facilitator",
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_PUBLIC_BASE_URL: "http://127.0.0.1:8403",
    });

    expect(config.bazaarBaseUrl).toBe("http://facilitator:8402/");
    expect(() => loadConfig({
      MCP_TRANSPORT: "http",
      BAZAAR_BASE_URL: "http://other:8402",
      BAZAAR_INSECURE_HTTP_HOSTS: "facilitator",
    })).toThrow(/BAZAAR_BASE_URL must use HTTPS/u);
  });

  it("requires a canonical public URL when hosted HTTP binds beyond loopback", () => {
    expect(() => loadConfig({
      MCP_TRANSPORT: "http",
      MCP_HTTP_HOST: "0.0.0.0",
    })).toThrow(/MCP_PUBLIC_BASE_URL/u);

    expect(() => loadConfig({
      MCP_TRANSPORT: "http",
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_PUBLIC_BASE_URL: "http://public.example.test:8403",
    })).toThrow(/MCP_PUBLIC_BASE_URL must use HTTPS/u);
  });

  it("requires valid token hashes when bearer authentication is enabled", () => {
    expect(() => loadConfig({
      MCP_TRANSPORT: "http",
      MCP_REQUIRE_TOKEN: "true",
    })).toThrow(/MCP_TOKENS_SHA256/u);

    const first = "a".repeat(64);
    const second = "B".repeat(64);
    const config = loadConfig({
      MCP_TRANSPORT: "http",
      MCP_REQUIRE_TOKEN: "true",
      MCP_TOKENS_SHA256: `${first}, ${second}`,
    });
    expect(config.tokenHashes).toEqual([first, second.toLowerCase()]);
  });

  it.each([
    ["X402_MAX_PAYMENT_UNITS", "0"],
    ["X402_MAX_PAYMENT_UNITS", "1.5"],
    ["X402_WINDOW_CAP_UNITS", "-1"],
    ["X402_WINDOW_SECONDS", "0"],
    ["X402_WINDOW_SECONDS", "1.5"],
    ["X402_AUTO_APPROVE_MAX_UNITS", "-1"],
  ])("rejects unsafe stdio setting %s=%s", (name, value) => {
    expect(() => loadConfig(stdioEnv({ [name]: value }))).toThrow(name);
  });

  it("selects only the matching pubnet secret and requires an HTTPS RPC URL", () => {
    const pubnetSecret = `S${"B".repeat(55)}`;
    const config = loadConfig({
      ...stdioEnv(),
      STELLAR_NETWORK: "stellar:pubnet",
      STELLAR_PUBNET_SECRET: pubnetSecret,
      STELLAR_PUBNET_RPC_URL: "https://rpc.example.test",
    });

    expect(config.payer?.network).toBe("stellar:pubnet");
    expect(config.payer?.secret()).toBe(pubnetSecret);
    expect(config.payer?.rpcUrl).toBe("https://rpc.example.test/");
  });
});

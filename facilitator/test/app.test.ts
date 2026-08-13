import { describe, expect, it, vi } from "vitest";

import { createApp, type AppEngine } from "../src/app.js";

const requirements = {
  scheme: "exact",
  network: "stellar:testnet",
  amount: "100000",
  asset: "Casset",
  payTo: "Gpayee",
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};

const paymentPayload = {
  x402Version: 2,
  resource: { url: "https://merchant.example/resource" },
  accepted: requirements,
  payload: { transaction: "opaque-xdr" },
};

const body = { x402Version: 2, paymentPayload, paymentRequirements: requirements };

const engine = (overrides: Partial<AppEngine> = {}): AppEngine => ({
  network: "stellar:testnet",
  verify: vi.fn(async () => ({ isValid: true, payer: "Gpayer" })),
  settle: vi.fn(async () => ({
    success: true,
    transaction: "a".repeat(64),
    network: "stellar:testnet",
    payer: "Gpayer",
  })),
  supportedKinds: () => ({
    kinds: [{
      x402Version: 2,
      scheme: "exact",
      network: "stellar:testnet",
      extra: { areFeesSponsored: true },
    }],
    signers: { "stellar:*": ["Gchannel", "Gfee"] },
  }),
  health: async () => ({
    rpc: "ok",
    horizon: "ok",
    ledgerDrift: 1,
    channels: [{ pub: "Gchannel", ok: true, balanceXlm: "10.0000000" }],
  }),
  ...overrides,
});

describe("createApp", () => {
  it("reports the scaffold health shape without a database", async () => {
    const response = await createApp({}).request("/health");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      service: "x402-stellar-facilitator",
      networks: [],
      db: "not_configured",
      catalog: { listings: 0 },
    });
  });

  it("reports degraded health when the database check fails", async () => {
    const app = createApp({
      checkDb: async () => {
        throw new Error("database unavailable");
      },
    });

    const response = await app.request("/health");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "degraded",
      service: "x402-stellar-facilitator",
      networks: [],
      db: "error",
      catalog: { listings: 0 },
    });
  });

  it("returns JSON for unknown routes", async () => {
    const response = await createApp({}).request("/missing");

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("advertises only enabled exact Stellar kinds and deduplicates signers", async () => {
    const second = engine({
      network: "stellar:pubnet",
      supportedKinds: () => ({
        kinds: [{
          x402Version: 2,
          scheme: "exact",
          network: "stellar:pubnet",
          extra: { areFeesSponsored: true },
        }],
        signers: { "stellar:*": ["Gfee", "Gpubnet"] },
      }),
    });
    const response = await createApp({ engines: [engine(), second] }).request("/supported");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      kinds: [
        { x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } },
        { x402Version: 2, scheme: "exact", network: "stellar:pubnet", extra: { areFeesSponsored: true } },
      ],
      extensions: ["bazaar"],
      signers: { "stellar:*": ["Gchannel", "Gfee", "Gpubnet"] },
    });
  });

  it("dispatches verify by the exact payment requirements network without touching settlement state", async () => {
    const selected = engine();
    const store = { settle: vi.fn() };
    const response = await createApp({ engines: [selected], settlementStore: store }).request("/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ isValid: true, payer: "Gpayer" });
    expect(selected.verify).toHaveBeenCalledWith(paymentPayload, requirements);
    expect(store.settle).not.toHaveBeenCalled();
  });

  it("returns invalid_network for an unknown verify network", async () => {
    const unknown = {
      ...body,
      paymentRequirements: { ...requirements, network: "stellar:futurenet" },
    };
    const response = await createApp({ engines: [engine()] }).request("/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(unknown),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ isValid: false, invalidReason: "invalid_network" });
  });

  it("maps malformed verify and settle bodies to non-null registry reasons", async () => {
    const app = createApp({ engines: [engine()] });
    const verifyResponse = await app.request("/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const settleResponse = await app.request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    expect(verifyResponse.status).toBe(200);
    await expect(verifyResponse.json()).resolves.toEqual({ isValid: false, invalidReason: "invalid_payload" });
    expect(settleResponse.status).toBe(200);
    await expect(settleResponse.json()).resolves.toEqual({
      success: false,
      transaction: "",
      network: "stellar:testnet",
      errorReason: "invalid_payload",
    });
  });

  it("idempotency-wraps settle and returns its recorded response", async () => {
    const selected = engine();
    const recorded = {
      success: true,
      transaction: "b".repeat(64),
      network: "stellar:testnet",
      payer: "Gpayer",
    };
    const store = {
      settle: vi.fn(async (_key: string, _hash: string, _network: string, execute: () => Promise<unknown>) => {
        await execute();
        return recorded;
      }),
    };
    const response = await createApp({
      engines: [selected],
      settlementStore: store,
      replayKey: () => "auth-key",
    }).request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(recorded);
    expect(store.settle).toHaveBeenCalledWith(
      "auth-key",
      expect.stringMatching(/^[a-f0-9]{64}$/),
      "stellar:testnet",
      expect.any(Function),
    );
    expect(selected.settle).toHaveBeenCalledTimes(1);
  });

  it("verifies settlement before creating replay state or entering the channel queue", async () => {
    const selected = engine({
      verify: vi.fn(async () => ({
        isValid: false,
        payer: "Gpayer",
        invalidReason: "insufficient_funds",
      })),
    });
    const store = { settle: vi.fn() };
    const response = await createApp({
      engines: [selected],
      settlementStore: store,
      replayKey: () => "auth-key",
    }).request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    await expect(response.json()).resolves.toEqual({
      success: false,
      transaction: "",
      network: "stellar:testnet",
      errorReason: "insufficient_funds",
      payer: "Gpayer",
    });
    expect(store.settle).not.toHaveBeenCalled();
    expect(selected.settle).not.toHaveBeenCalled();
  });

  it("returns a completed duplicate verbatim without re-verifying consumed authorization", async () => {
    const selected = engine({
      verify: vi.fn(async () => ({ isValid: false, invalidReason: "invalid_transaction_state" })),
    });
    const recorded = {
      success: true,
      transaction: "c".repeat(64),
      network: "stellar:testnet",
      payer: "Gpayer",
    };
    const store = {
      lookup: vi.fn(async () => ({ state: "completed" as const, response: recorded })),
      settle: vi.fn(),
    };
    const response = await createApp({
      engines: [selected],
      settlementStore: store,
      replayKey: () => "auth-key",
    }).request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    await expect(response.json()).resolves.toEqual(recorded);
    expect(selected.verify).not.toHaveBeenCalled();
    expect(store.settle).not.toHaveBeenCalled();
  });

  it("waits for a submitting duplicate without re-verifying consumed authorization", async () => {
    const selected = engine({
      verify: vi.fn(async () => ({ isValid: false, invalidReason: "invalid_transaction_state" })),
    });
    const recorded = {
      success: true,
      transaction: "d".repeat(64),
      network: "stellar:testnet",
      payer: "Gpayer",
    };
    const store = {
      lookup: vi.fn(async () => ({ state: "submitting" as const })),
      settle: vi.fn(async () => recorded),
    };
    const response = await createApp({
      engines: [selected],
      settlementStore: store,
      replayKey: () => "auth-key",
    }).request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    await expect(response.json()).resolves.toEqual(recorded);
    expect(selected.verify).not.toHaveBeenCalled();
    expect(selected.settle).not.toHaveBeenCalled();
    expect(store.settle).toHaveBeenCalledTimes(1);
  });

  it("normalizes settlement failures before the replay store records them", async () => {
    const selected = engine({
      settle: vi.fn(async () => ({
        success: false,
        transaction: "",
        network: "stellar:testnet",
        errorReason: "provider_specific_failure",
      })),
    });
    const store = {
      settle: vi.fn(async (
        _key: string,
        _hash: string,
        _network: string,
        execute: () => Promise<Record<string, unknown>>,
      ) => execute()),
    };
    const response = await createApp({
      engines: [selected],
      settlementStore: store,
      replayKey: () => "auth-key",
    }).request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    await expect(response.json()).resolves.toEqual({
      success: false,
      transaction: "",
      network: "stellar:testnet",
      errorReason: "unexpected_settle_error",
    });
  });

  it("never exposes an upstream transaction hash on a failed settle response", async () => {
    const selected = engine({
      settle: vi.fn(async () => ({
        success: false,
        transaction: "e".repeat(64),
        network: "stellar:testnet",
        errorReason: "settle_exact_stellar_transaction_failed",
      })),
    });
    const store = {
      settle: vi.fn(async (
        _key: string,
        _hash: string,
        _network: string,
        execute: () => Promise<Record<string, unknown>>,
      ) => execute()),
    };
    const response = await createApp({
      engines: [selected],
      settlementStore: store,
      replayKey: () => "auth-key",
    }).request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    await expect(response.json()).resolves.toMatchObject({
      success: false,
      transaction: "",
      errorReason: "settle_exact_stellar_transaction_failed",
    });
  });

  it("rejects accepted/outer requirement drift before it can poison a replay key", async () => {
    const selected = engine();
    const store = { settle: vi.fn() };
    const response = await createApp({
      engines: [selected],
      settlementStore: store,
      replayKey: () => "auth-key",
    }).request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...body,
        paymentRequirements: { ...requirements, amount: "999999" },
      }),
    });

    await expect(response.json()).resolves.toEqual({
      success: false,
      transaction: "",
      network: "stellar:testnet",
      errorReason: "invalid_payment_requirements",
    });
    expect(selected.verify).not.toHaveBeenCalled();
    expect(store.settle).not.toHaveBeenCalled();
  });

  it("surfaces per-network and database health", async () => {
    const response = await createApp({
      engines: [engine()],
      checkDb: async () => undefined,
    }).request("/health");

    await expect(response.json()).resolves.toEqual({
      status: "ok",
      service: "x402-stellar-facilitator",
      networks: {
        "stellar:testnet": {
          rpc: "ok",
          horizon: "ok",
          ledgerDrift: 1,
          channels: [{ pub: "Gchannel", ok: true, balanceXlm: "10.0000000" }],
        },
      },
      db: "ok",
      catalog: { listings: 0 },
    });
  });
});

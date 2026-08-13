import { describe, expect, it, vi } from "vitest";

import { createApp, type AppEngine, type AppSettlementStore } from "../src/app.js";

const accepted = {
  scheme: "upto",
  network: "stellar:testnet",
  amount: "100",
  asset: "CPLAY",
  payTo: "GSELLER",
  maxTimeoutSeconds: 60,
  extra: {
    areFeesSponsored: true,
    upto: {
      mode: "allowance",
      spender: "GSPENDER",
      validAfter: 1_786_500_000,
      deadline: 1_786_500_060,
    },
  },
};

const paymentPayload = {
  x402Version: 2,
  accepted,
  payload: { transaction: "opaque-approve-xdr" },
};

const request = (requirements = accepted) => ({
  x402Version: 2,
  paymentPayload,
  paymentRequirements: requirements,
});

function post(path: string, value: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  });
}

function engine(overrides: Partial<AppEngine> = {}): AppEngine {
  return {
    network: "stellar:testnet",
    verify: vi.fn(async () => ({ isValid: true, payer: "GPAYER" })),
    settle: vi.fn(async () => ({
      success: true,
      transaction: "a".repeat(64),
      network: "stellar:testnet",
      payer: "GPAYER",
      amount: "37",
    })),
    supportedKinds: () => ({
      kinds: [{
        x402Version: 2,
        scheme: "upto",
        network: "stellar:testnet",
        extra: {
          areFeesSponsored: true,
          upto: { mode: "allowance", spender: "GSPENDER" },
        },
      }],
      signers: { "stellar:*": ["GSPENDER"] },
    }),
    health: async () => ({ rpc: "ok", horizon: "ok", ledgerDrift: 0, channels: [] }),
    ...overrides,
  };
}

function store(
  phase: "submitting" | "approved" = "submitting",
  approvalTransaction?: string,
): AppSettlementStore {
  return {
    settle: vi.fn(async (_key, _hash, _network, execute) => execute({
      phase,
      ...(approvalTransaction === undefined ? {} : { approvalTransaction }),
      recordSubmitted: async () => undefined,
      recordApproved: async () => undefined,
      recordTerminal: () => undefined,
      reconcileSubmitted: async () => undefined,
    })),
  };
}

describe("upto HTTP routing", () => {
  it("accepts upto at verify with requirements.amount equal to MAX", async () => {
    const selected = engine();
    const response = await createApp({ engines: [selected] }).fetch(post("/verify", request()));

    await expect(response.json()).resolves.toEqual({ isValid: true, payer: "GPAYER" });
    expect(selected.verify).toHaveBeenCalledWith(paymentPayload, accepted);
  });

  it("allows only settle-time amount variance and invokes settle verification against MAX", async () => {
    const selected = engine();
    const selectedStore = store();
    const actual = { ...accepted, amount: "37" };
    const response = await createApp({
      engines: [selected],
      settlementStore: selectedStore,
      replayKey: () => "auth",
    }).fetch(post("/settle", request(actual)));

    await expect(response.json()).resolves.toMatchObject({ success: true, amount: "37" });
    expect(selected.verify).toHaveBeenCalledWith(paymentPayload, actual, {
      phase: "settle",
      approved: false,
    });
    expect(selected.settle).toHaveBeenCalledWith(
      paymentPayload,
      actual,
      expect.objectContaining({ phase: "submitting" }),
    );
  });

  it("resumes an approved row and passes its approval hash into tx2-only settlement", async () => {
    const approvalTransaction = "b".repeat(64);
    const selected = engine();
    const selectedStore = store("approved", approvalTransaction);
    selectedStore.lookup = vi.fn(async () => ({
      state: "approved" as const,
      approvalTransaction,
    }));
    const actual = { ...accepted, amount: "37" };
    const response = await createApp({
      engines: [selected],
      settlementStore: selectedStore,
      replayKey: () => "auth",
    }).fetch(post("/settle", request(actual)));

    await expect(response.json()).resolves.toMatchObject({ success: true });
    expect(selected.verify).not.toHaveBeenCalled();
    expect(selected.settle).toHaveBeenCalledWith(
      paymentPayload,
      actual,
      expect.objectContaining({ phase: "approved", approvalTransaction }),
    );
  });

  it("preserves successful zero settlement with an empty transaction", async () => {
    const selected = engine({
      settle: vi.fn(async () => ({
        success: true,
        transaction: "",
        network: "stellar:testnet",
        payer: "GPAYER",
        amount: "0",
      })),
    });
    const response = await createApp({
      engines: [selected],
      settlementStore: store(),
      replayKey: () => "auth",
    }).fetch(post("/settle", request({ ...accepted, amount: "0" })));

    await expect(response.json()).resolves.toEqual({
      success: true,
      transaction: "",
      network: "stellar:testnet",
      payer: "GPAYER",
      amount: "0",
    });
  });

  it("refuses an internally inconsistent upto success before recording it", async () => {
    const selected = engine({
      settle: vi.fn(async () => ({
        success: true,
        transaction: "a".repeat(64),
        network: "stellar:testnet",
        payer: "GPAYER",
        amount: "100",
      })),
    });
    const response = await createApp({
      engines: [selected],
      settlementStore: store(),
      replayKey: () => "auth",
    }).fetch(post("/settle", request({ ...accepted, amount: "37" })));

    await expect(response.json()).resolves.toMatchObject({
      success: false,
      transaction: "",
      amount: "37",
      errorReason: "unexpected_settle_error",
    });
  });

  it("returns a settled upto replay byte-for-byte from recorded state", async () => {
    const selected = engine();
    let recorded: Record<string, unknown> | undefined;
    const selectedStore: AppSettlementStore = {
      lookup: vi.fn(async () => recorded
        ? { state: "completed" as const, response: recorded }
        : { state: "absent" as const }),
      settle: vi.fn(async (_key, _hash, _network, execute) => {
        recorded = await execute({
          phase: "submitting",
          recordSubmitted: async () => undefined,
          recordApproved: async () => undefined,
          recordTerminal: () => undefined,
          reconcileSubmitted: async () => undefined,
        });
        return recorded;
      }),
    };
    const app = createApp({
      engines: [selected],
      settlementStore: selectedStore,
      replayKey: () => "auth",
    });
    const actual = { ...accepted, amount: "37" };

    const first = await (await app.fetch(post("/settle", request(actual)))).text();
    const duplicate = await (await app.fetch(post("/settle", request(actual)))).text();

    expect(duplicate).toBe(first);
    expect(selected.settle).toHaveBeenCalledTimes(1);
  });

  it("propagates over-MAX rejection before creating replay state", async () => {
    const selected = engine({
      verify: vi.fn(async () => ({
        isValid: false,
        payer: "GPAYER",
        invalidReason: "invalid_upto_stellar_payload_settlement_exceeds_amount",
      })),
    });
    const selectedStore = store();
    const response = await createApp({
      engines: [selected],
      settlementStore: selectedStore,
      replayKey: () => "auth",
    }).fetch(post("/settle", request({ ...accepted, amount: "150" })));

    await expect(response.json()).resolves.toMatchObject({
      success: false,
      amount: "150",
      errorReason: "invalid_upto_stellar_payload_settlement_exceeds_amount",
    });
    expect(selectedStore.settle).not.toHaveBeenCalled();
    expect(selected.settle).not.toHaveBeenCalled();
  });

  it("still rejects non-amount drift before replay ownership", async () => {
    const selected = engine();
    const selectedStore = store();
    const response = await createApp({
      engines: [selected],
      settlementStore: selectedStore,
      replayKey: () => "auth",
    }).fetch(post("/settle", request({ ...accepted, payTo: "GATTACKER", amount: "37" })));

    await expect(response.json()).resolves.toMatchObject({
      success: false,
      amount: "37",
      errorReason: "invalid_payment_requirements",
    });
    expect(selected.verify).not.toHaveBeenCalled();
    expect(selectedStore.settle).not.toHaveBeenCalled();
  });
});

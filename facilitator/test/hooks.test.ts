import { describe, expect, it, vi } from "vitest";

import {
  bindingFailureForSettle,
  verifyWithBinding,
  type BindingHookDependencies,
} from "../src/hooks.js";

const requirement = {
  scheme: "exact",
  network: "stellar:testnet",
  asset: "Casset",
  payTo: "Gpayee",
  amount: "10",
  maxTimeoutSeconds: 60,
};
const payload = {
  resource: { url: "https://api.example.test/report" },
  payload: { transaction: "xdr" },
};

const deps = (overrides: Partial<BindingHookDependencies> = {}): BindingHookDependencies => ({
  mode: "enforce",
  derivePayer: () => "Gpayer",
  paymentIntent: (accepted, url) => ({ ...accepted, resourceUrl: url }),
  readHorizonRoot: async () => ({ history_latest_ledger: 100, core_latest_ledger: 101 }),
  readRpcLatestLedger: async () => 100,
  verifyBinding: () => undefined,
  ...overrides,
});

describe("verifyWithBinding", () => {
  it("never lets kit validation approve an upstream rejection", async () => {
    const binding = vi.fn();
    const upstream = vi.fn(async () => ({ isValid: false, invalidReason: "upstream_denied" }));

    await expect(verifyWithBinding(upstream, payload, requirement, deps({ verifyBinding: binding }))).resolves.toEqual({
      isValid: false,
      invalidReason: "upstream_denied",
    });
    expect(binding).not.toHaveBeenCalled();
  });

  it("narrows an upstream approval on an enforced kit binding drift", async () => {
    await expect(
      verifyWithBinding(
        async () => ({ isValid: true, payer: "Gpayer" }),
        payload,
        requirement,
        deps({ verifyBinding: () => { throw new Error("Signed transaction asset differed"); } }),
      ),
    ).resolves.toEqual({
      isValid: false,
      payer: "Gpayer",
      invalidReason: "invalid_exact_stellar_binding_asset",
    });
  });

  it("observes a binding drift as one structured event without narrowing", async () => {
    const logger = vi.fn();
    await expect(
      verifyWithBinding(
        async () => ({ isValid: true, payer: "Gpayer" }),
        payload,
        requirement,
        deps({
          mode: "observe",
          logger,
          verifyBinding: () => { throw new Error("Signed transaction amount differed"); },
        }),
      ),
    ).resolves.toEqual({ isValid: true, payer: "Gpayer" });

    expect(logger).toHaveBeenCalledTimes(1);
    expect(logger).toHaveBeenCalledWith({ event: "kit_divergence", reason: "amount" });
  });

  it("turns disagreeing trusted ledger sources into an invalid_network rejection", async () => {
    await expect(
      verifyWithBinding(
        async () => ({ isValid: true, payer: "Gpayer" }),
        payload,
        requirement,
        deps({ readRpcLatestLedger: async () => 200 }),
      ),
    ).resolves.toEqual({ isValid: false, payer: "Gpayer", invalidReason: "invalid_network" });
  });

  it("does not treat infrastructure disagreement as an observe-only binding drift", async () => {
    await expect(
      verifyWithBinding(
        async () => ({ isValid: true, payer: "Gpayer" }),
        payload,
        requirement,
        deps({ mode: "observe", readHorizonRoot: async () => { throw new Error("horizon unavailable"); } }),
      ),
    ).resolves.toEqual({ isValid: false, payer: "Gpayer", invalidReason: "invalid_network" });
  });

  it("bounds authorization against trusted Horizon while cross-checking RPC drift", async () => {
    const verifyBinding = vi.fn();
    await verifyWithBinding(
      async () => ({ isValid: true, payer: "Gpayer" }),
      payload,
      requirement,
      deps({ readRpcLatestLedger: async () => 105, verifyBinding }),
    );
    expect(verifyBinding).toHaveBeenCalledWith(
      "xdr",
      expect.anything(),
      "Gpayer",
      { currentLedger: 101 },
    );
  });

  it("returns a settlement failure response rather than throwing for pre-settlement binding failure", async () => {
    const response = await bindingFailureForSettle(payload, requirement, deps({
      verifyBinding: () => { throw new Error("Signed transaction payee differed"); },
    }));

    expect(response).toMatchObject({
      success: false,
      network: "stellar:testnet",
      transaction: "",
      errorReason: "invalid_exact_stellar_binding_payee",
    });
  });
});

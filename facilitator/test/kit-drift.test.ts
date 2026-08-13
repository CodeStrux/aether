import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import {
  PaymentPayloadV2Schema as UpstreamPaymentPayloadSchema,
  PaymentRequiredV2Schema as UpstreamPaymentRequiredSchema,
  PaymentRequirementsV2Schema as UpstreamPaymentRequirementsSchema,
} from "@x402/core/schemas";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { Keypair } from "@stellar/stellar-sdk";
import {
  decodePaymentPayload,
  decodePaymentRequired,
  decodeSettlementResponse,
  FacilitatorRequestSchema,
  PaymentPayloadSchema,
  PaymentRequirementsSchema,
  PaymentRequiredSchema,
  SettlementResponseSchema,
  VerifyResponseSchema,
} from "x402-stellar-kit";

const kitRoot = (): string => {
  let directory = dirname(fileURLToPath(import.meta.resolve("x402-stellar-kit")));
  while (!existsSync(join(directory, "fixtures", "x402"))) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error("installed x402-stellar-kit fixtures were not found");
    directory = parent;
  }
  return directory;
};

const validators: Record<string, { safeParse(value: unknown): { success: boolean } }> = {
  "payment-payload.decoded.json": PaymentPayloadSchema,
  "payment-required.decoded.json": PaymentRequiredSchema,
  "settle-response.decoded.json": SettlementResponseSchema,
  "settlement-response.decoded.json": SettlementResponseSchema,
  "verify-response-fail.decoded.json": VerifyResponseSchema,
  "verify-response-ok.decoded.json": VerifyResponseSchema,
};

const upstreamWireVerdict = (name: string, value: unknown): boolean | undefined => {
  if (name === "payment-payload.decoded.json") {
    return UpstreamPaymentPayloadSchema.safeParse(value).success;
  }
  if (name === "payment-required.decoded.json") {
    return UpstreamPaymentRequiredSchema.safeParse(value).success;
  }
  if (name.endsWith("-request.decoded.json")) {
    const request = value as { paymentPayload?: unknown; paymentRequirements?: unknown };
    return UpstreamPaymentPayloadSchema.safeParse(request.paymentPayload).success &&
      UpstreamPaymentRequirementsSchema.safeParse(request.paymentRequirements).success;
  }
  return undefined;
};

describe("installed x402-stellar-kit fixture drift", () => {
  it("validates every shipped x402 JSON fixture through its applicable offline kit validator", async () => {
    const fixtures = join(kitRoot(), "fixtures", "x402");
    const names = (await readdir(fixtures)).filter((name) => name.endsWith(".json")).sort();
    expect(names.length).toBeGreaterThan(0);

    const unclassified: string[] = [];
    for (const name of names) {
      const value = JSON.parse(await readFile(join(fixtures, name), "utf8")) as unknown;
      const validator = validators[name];
      if (validator) {
        expect(validator.safeParse(value).success, name).toBe(true);
        const upstream = upstreamWireVerdict(name, value);
        if (upstream !== undefined) expect(upstream, `${name}: upstream`).toBe(true);
        continue;
      }
      if (name.endsWith("-request.decoded.json")) {
        const request = value as { paymentPayload?: unknown; paymentRequirements?: unknown };
        expect(FacilitatorRequestSchema.safeParse(value).success, `${name}: kit request`).toBe(true);
        expect(upstreamWireVerdict(name, value), `${name}: upstream request`).toBe(true);
        continue;
      }
      unclassified.push(name);
    }
    expect(unclassified).toEqual([]);
  });

  it("round-trips every shipped encoded x402 fixture through the matching kit decoder", async () => {
    const fixtures = join(kitRoot(), "fixtures", "x402");
    for (const name of (await readdir(fixtures)).filter((name) => name.endsWith(".encoded.txt")).sort()) {
      const encoded = (await readFile(join(fixtures, name), "utf8")).trim();
      if (name.startsWith("payment-payload")) expect(decodePaymentPayload(encoded)).toBeDefined();
      else if (name.startsWith("payment-required")) expect(decodePaymentRequired(encoded)).toBeDefined();
      else if (name.startsWith("settlement-response")) expect(decodeSettlementResponse(encoded)).toBeDefined();
      else throw new Error(`no offline decoder registered for ${name}`);
    }
  });

  it("agrees with the actual upstream scheme on pre-RPC version and scheme rejections", async () => {
    const request = JSON.parse(await readFile(
      join(kitRoot(), "fixtures", "x402", "verify-request.decoded.json"),
      "utf8",
    )) as { paymentPayload: any; paymentRequirements: any };
    const signer = createEd25519Signer(Keypair.random().secret(), "stellar:testnet");
    const upstream = new ExactStellarScheme([signer], {
      rpcConfig: { url: "http://127.0.0.1:1" },
    });

    const wrongVersion = { ...request.paymentPayload, x402Version: 99 };
    expect(PaymentPayloadSchema.safeParse(wrongVersion).success).toBe(false);
    await expect(upstream.verify(wrongVersion, request.paymentRequirements)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_x402_version",
    });

    const wrongRequirements = { ...request.paymentRequirements, scheme: "upto" };
    expect(PaymentRequirementsSchema.safeParse(wrongRequirements).success).toBe(false);
    await expect(upstream.verify(request.paymentPayload, wrongRequirements)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "unsupported_scheme",
    });
  });
});

describe("live-RPC-only fixture checks", () => {
  it.skip.each([
    ["payment-payload.decoded.json", "exact simulation, fee ceiling, events, and auth status require live RPC"],
    ["verify-request.decoded.json", "exact simulation, ledger timing, and auth status require live RPC"],
    ["settle-request.decoded.json", "settlement rebuild, submission, and terminal confirmation require live RPC"],
  ])("%s — skipped: %s", () => undefined);
});

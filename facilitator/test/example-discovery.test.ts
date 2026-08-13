import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { declareDiscovery } from "../../examples/seller-hono/discovery.js";
import {
  createExtensionForwardingFetch,
  recordBazaarEvidence,
} from "../../e2e/local-flow.ts";
import { playTopUpAmount } from "../../e2e/setup-play.ts";

describe("declareDiscovery", () => {
  it("declares a GET resource with documented parameters and a self-validating schema", () => {
    const declaration = declareDiscovery({
      method: "GET",
      query: {
        from: {
          description: "ISO 4217 currency code to convert from.",
          example: "USD",
        },
        to: {
          description: "ISO 4217 currency code to convert to.",
          example: "CRC",
        },
      },
      output: {
        type: "json",
        example: { from: "USD", to: "CRC", rate: "512.34", amount: "512.34" },
      },
    });

    expect(declaration.bazaar.info.input).toMatchObject({
      type: "http",
      method: "GET",
      queryParams: { from: "USD", to: "CRC" },
    });
    expect(declaration.bazaar.info.output).toEqual({
      type: "json",
      example: { from: "USD", to: "CRC", rate: "512.34", amount: "512.34" },
    });
    expect(declaration.bazaar).not.toHaveProperty("routeTemplate");
    const schema = declaration.bazaar.schema as {
      properties: { input: { properties: { queryParams: { properties: unknown } } } };
    };
    expect(schema.properties.input.properties.queryParams.properties).toMatchObject({
      from: { description: "ISO 4217 currency code to convert from." },
      to: { description: "ISO 4217 currency code to convert to." },
    });

    const validate = new Ajv2020({ strict: false }).compile(declaration.bazaar.schema);
    expect(validate(declaration.bazaar.info)).toBe(true);
  });
});

describe("PLAY setup", () => {
  it("tops up only the fixed-precision deficit and is a no-op at the target", () => {
    expect(playTopUpAmount("0")).toBe("100");
    expect(playTopUpAmount("99.9999000")).toBe("0.0001");
    expect(playTopUpAmount("100.0000000")).toBeUndefined();
    expect(playTopUpAmount("125.5000000")).toBeUndefined();
  });
});

describe("createExtensionForwardingFetch", () => {
  it("forwards the exact challenge extensions in the signed payment payload", async () => {
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");
    const decode = (value: string): any => JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    const extensions = { bazaar: { info: { input: { type: "http", method: "GET" } } } };
    let receivedPayload: any;
    const fetchLike: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const signature = headers.get("PAYMENT-SIGNATURE");
      if (signature === null) {
        return new Response("payment required", {
          status: 402,
          headers: { "PAYMENT-REQUIRED": encode({ extensions }) },
        });
      }
      receivedPayload = decode(signature);
      return new Response("paid");
    };
    const fetchWithExtensions = createExtensionForwardingFetch({
      HEADERS: { paymentRequired: "PAYMENT-REQUIRED", paymentSignature: "PAYMENT-SIGNATURE" },
      decodePaymentRequired: decode,
      decodePaymentPayload: decode,
      encodePaymentPayload: encode,
    }, fetchLike);

    await fetchWithExtensions("http://seller.test/convert?from=USD&to=CRC");
    await fetchWithExtensions("http://seller.test/convert?from=USD&to=CRC", {
      headers: {
        "PAYMENT-SIGNATURE": encode({
          x402Version: 2,
          resource: { url: "http://seller.test/convert?from=USD&to=CRC" },
          accepted: { scheme: "exact" },
          payload: { transaction: "xdr" },
        }),
      },
    });

    expect(receivedPayload.extensions).toEqual(extensions);
  });

  it("records a successful Bazaar proof exactly once", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "x402f-evidence-"));
    const target = resolve(directory, "evidence.md");
    const transaction = "a".repeat(64);
    await writeFile(target, "# Evidence\n", "utf8");

    await recordBazaarEvidence(transaction, target, new Date("2026-08-12T12:00:00Z"));
    await recordBazaarEvidence(transaction, target, new Date("2026-08-13T12:00:00Z"));

    const evidence = await readFile(target, "utf8");
    expect(evidence.match(/bazaar-local-flow/gu)).toHaveLength(1);
    expect(evidence).toContain(
      `2026-08-12 | stellar:testnet | exact | settled \`${transaction}\` | \`bazaar-local-flow\``,
    );
  });
});

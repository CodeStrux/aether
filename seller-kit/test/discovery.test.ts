import { describe, expect, it } from "vitest";

import { validateBazaarExtension } from "@codestrux/aether-facilitator/src/bazaar/validate.ts";

import {
  SellerDiscoveryError,
  declareDiscovery,
  withDiscovery,
} from "../src/index.js";

const declaration = () => declareDiscovery({
  method: "GET",
  query: {
    from: {
      description: "ISO 4217 currency code to convert from.",
      example: "USD",
    },
    to: {
      description: "ISO 4217 currency code to convert to.",
      example: "CRC",
      required: false,
    },
  },
  output: {
    type: "json",
    format: "application/json",
    example: { from: "USD", to: "CRC", rate: "512.34" },
  },
  routeTemplate: "/convert",
});

const requirements = () => ({
  price: "0.0001",
  payTo: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  asset: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
  network: "stellar:testnet",
  facilitator: { verify: async () => ({}), settle: async () => ({}) },
  resource: {
    url: "http://127.0.0.1:8404/convert?from=USD&to=CRC",
    description: "Deterministic foreign-exchange quote API.",
    mimeType: "application/json",
    serviceName: "Deterministic FX",
    tags: ["fx", "currency", "quote"],
    iconUrl: "https://seller.example/icon.svg",
  },
});

describe("declareDiscovery", () => {
  it("derives matching examples and per-parameter JSON Schema descriptions", () => {
    const result = declaration();

    expect(result.bazaar.info).toEqual({
      input: {
        type: "http",
        method: "GET",
        queryParams: { from: "USD", to: "CRC" },
      },
      output: {
        type: "json",
        format: "application/json",
        example: { from: "USD", to: "CRC", rate: "512.34" },
      },
    });
    expect(result.bazaar.routeTemplate).toBe("/convert");
    const schema = result.bazaar.schema as any;
    expect(schema.properties.input.properties.queryParams.properties).toMatchObject({
      from: { type: "string", description: "ISO 4217 currency code to convert from." },
      to: { type: "string", description: "ISO 4217 currency code to convert to." },
    });
    expect(schema.properties.input.properties.queryParams.required).toEqual(["from"]);
  });

  it.each([
    ["invalid_parameter", { method: "GET", query: { "": { description: "from", example: "USD" } }, output: { type: "json", example: {} } }],
    ["invalid_route_template", { method: "GET", query: {}, output: { type: "json", example: {} }, routeTemplate: "/../admin" }],
  ])("rejects invalid declarations with code %s", (code, config) => {
    expect(() => declareDiscovery(config as any)).toThrowError(
      expect.objectContaining({ name: "SellerDiscoveryError", code }),
    );
  });

  it.each([
    ["non-finite number", Number.NaN],
    ["bigint", 1n],
    ["undefined", undefined],
    ["non-JSON object", new Date("2026-08-12T00:00:00Z")],
  ])("rejects a runtime %s output example", (_label, example) => {
    expect(() => declareDiscovery({
      method: "GET",
      query: {},
      output: { type: "json", example },
    } as any)).toThrowError(expect.objectContaining({ code: "invalid_output" }));
  });
});

describe("withDiscovery", () => {
  it("returns copied kit requirements with Bazaar metadata and preserves other extensions", () => {
    const original = {
      ...requirements(),
      extensions: { telemetry: { trace: true } },
    };
    const result = withDiscovery(original as any, declaration());

    expect(result).not.toBe(original);
    expect(result.resource).not.toBe(original.resource);
    expect(result.extensions).toEqual({
      telemetry: { trace: true },
      ...declaration(),
    });
    expect(original.extensions).toEqual({ telemetry: { trace: true } });
  });

  it("round-trips through facilitator validation without changing info or schema", () => {
    const discovery = declaration();
    const attached = withDiscovery(requirements() as any, discovery);
    const validation = validateBazaarExtension({
      resource: attached.resource,
      extensions: attached.extensions,
    });

    expect(validation?.valid).toBe(true);
    if (validation?.valid) {
      expect(validation.value.info).toEqual(discovery.bazaar.info);
      expect(validation.value.schema).toEqual(discovery.bazaar.schema);
      expect(validation.value.routeTemplate).toBe(discovery.bazaar.routeTemplate);
    }
  });

  it("rejects an existing Bazaar extension instead of overwriting it", () => {
    const existing = { ...requirements(), extensions: { bazaar: { existing: true } } };
    expect(() => withDiscovery(existing as any, declaration())).toThrowError(
      expect.objectContaining({ code: "bazaar_collision" }),
    );
  });

  it.each([
    ["invalid_resource_url", { resource: { url: "file:///etc/passwd" } }],
    ["invalid_metadata", { resource: { serviceName: "x".repeat(33) } }],
    ["invalid_metadata", { resource: { tags: ["FX", "fx"] } }],
    ["invalid_metadata", { resource: { iconUrl: "http://127.0.0.1/icon.svg" } }],
  ])("rejects a seller value the Bazaar would reject or soft-drop: %s", (code, change) => {
    const input = requirements() as any;
    input.resource = { ...input.resource, ...change.resource };
    expect(() => withDiscovery(input, declaration())).toThrowError(
      expect.objectContaining({ code }),
    );
  });

  it("rejects unsafe or mismatched declarations even after caller mutation", () => {
    const unsafe = structuredClone(declaration()) as any;
    unsafe.bazaar.schema.properties.input.properties.queryParams.properties.from.pattern = "(a+)+$";
    expect(() => withDiscovery(requirements() as any, unsafe)).toThrowError(
      expect.objectContaining({ code: "unsafe_schema" }),
    );

    const mismatch = structuredClone(declaration()) as any;
    mismatch.bazaar.info.input.method = "DELETE";
    expect(() => withDiscovery(requirements() as any, mismatch)).toThrowError(
      expect.objectContaining({ code: "info_schema_mismatch" }),
    );
  });

  it("bounds untrusted declaration trees and keeps submitted values out of errors", () => {
    const secret = "do-not-echo-this-example";
    const oversized = structuredClone(declaration()) as any;
    oversized.bazaar.info.output.example = Array.from({ length: 4_100 }, () => secret);

    let failure: unknown;
    try {
      withDiscovery(requirements() as any, oversized);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(SellerDiscoveryError);
    expect(failure).toMatchObject({ code: "info_too_complex" });
    expect(String(failure)).not.toContain(secret);
  });
});

import { describe, expect, it } from "vitest";

import type { BazaarListing } from "../src/bazaar-client.js";
import {
  ListingInputError,
  createListingFetch,
  materializeListingRequest,
} from "../src/request-adapter.js";

const dynamicListing = (overrides: Record<string, unknown> = {}): BazaarListing => ({
  resource: "https://seller.example/weather/:city",
  type: "http",
  accepts: [],
  lastSettleTx: "a".repeat(64),
  extensions: {
    bazaar: {
      routeTemplate: "/weather/:city",
      info: {
        input: {
          type: "http",
          method: "GET",
          queryParams: { units: "metric" },
          pathParams: { city: "San Jose" },
        },
        output: { type: "json" },
      },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          input: {
            type: "object",
            properties: {
              type: { const: "http" },
              method: { const: "GET" },
              queryParams: {
                type: "object",
                properties: {
                  units: { enum: ["metric", "imperial"] },
                  lang: { type: "array", items: { type: "string" } },
                },
                required: ["units"],
                additionalProperties: false,
              },
              pathParams: {
                type: "object",
                properties: { city: { type: "string", minLength: 1 } },
                required: ["city"],
                additionalProperties: false,
              },
            },
            required: ["type", "method", "queryParams", "pathParams"],
            additionalProperties: false,
          },
          output: { type: "object" },
        },
        required: ["input"],
      },
    },
  },
  ...overrides,
});

const bodyListing = (
  bodyType: "json" | "text" | "form-data",
  body: unknown,
): BazaarListing => ({
  resource: "https://seller.example/submit",
  type: "http",
  accepts: [],
  lastSettleTx: "b".repeat(64),
  extensions: {
    bazaar: {
      info: {
        input: { type: "http", method: "POST", bodyType, body },
      },
      schema: {
        type: "object",
        properties: {
          input: {
            type: "object",
            properties: {
              type: { const: "http" },
              method: { const: "POST" },
              bodyType: { const: bodyType },
              body: bodyType === "text" ? { type: "string" } : { type: "object" },
            },
            required: ["type", "method", "bodyType", "body"],
          },
        },
        required: ["input"],
      },
    },
  },
});

describe("materializeListingRequest", () => {
  it("encodes path segments and sorted repeated query parameters once", () => {
    const request = materializeListingRequest(dynamicListing(), {
      pathParams: { city: "San José/West" },
      queryParams: { units: "imperial", lang: ["en", "es"] },
    });

    expect(request.url).toBe(
      "https://seller.example/weather/San%20Jos%C3%A9%2FWest?lang=en&lang=es&units=imperial",
    );
    expect(request.method).toBe("GET");
    expect(request.info.input).toMatchObject({
      type: "http",
      method: "GET",
      pathParams: { city: "San José/West" },
      queryParams: { units: "imperial", lang: ["en", "es"] },
    });
  });

  it("rejects schema-invalid caller input", () => {
    expect(() => materializeListingRequest(dynamicListing(), {
      pathParams: { city: "San Jose" },
      queryParams: { units: "kelvin" },
    })).toThrow(ListingInputError);
  });

  it.each([
    ["native regex", {
      type: "object",
      properties: { units: { type: "string", pattern: "^(a+)+$" } },
    }],
    ["branching validation", { oneOf: [{ type: "object" }, { type: "object" }] }],
    ["pairwise validation", { type: "array", uniqueItems: true }],
  ])("rejects %s reached through a local ref into hidden data", (_name, target) => {
    const current = dynamicListing();
    const bazaar = current.extensions!.bazaar!;
    const schema = structuredClone(bazaar.schema) as Record<string, any>;
    schema.hidden = target;
    schema.properties.input.properties.queryParams = { $ref: "#/hidden" };

    expect(() => materializeListingRequest({
      ...current,
      extensions: { bazaar: { ...bazaar, schema } },
    }, {
      pathParams: { city: "San Jose" },
      queryParams: { units: "metric" },
    })).toThrow(ListingInputError);
  });

  it("rejects undeclared input fields and nested URL values", () => {
    expect(() => materializeListingRequest(dynamicListing(), {
      pathParams: { city: "San Jose" },
      queryParams: { units: { attacker: true } },
    })).toThrow(ListingInputError);
    expect(() => materializeListingRequest(dynamicListing(), {
      pathParams: { city: "San Jose" },
      queryParams: { units: "metric" },
      method: "DELETE",
    })).toThrow(ListingInputError);
  });

  it("keeps route-parameter parsing deterministic after a rejected template input", () => {
    expect(() => materializeListingRequest(dynamicListing(), {
      pathParams: {},
      queryParams: { units: "metric" },
    })).toThrow(ListingInputError);

    expect(materializeListingRequest(dynamicListing(), {
      pathParams: { city: "Cartago" },
      queryParams: { units: "metric" },
    }).url).toBe("https://seller.example/weather/Cartago?units=metric");
  });

  it("serializes JSON and text bodies deterministically", async () => {
    const json = materializeListingRequest(bodyListing("json", { value: 1 }), {
      body: { value: 2 },
    });
    const text = materializeListingRequest(bodyListing("text", "hello"), {
      body: "goodbye",
    });

    expect(json.headers).toEqual({ "content-type": "application/json" });
    expect(await new Response(json.body()).text()).toBe('{"value":2}');
    expect(text.headers).toEqual({ "content-type": "text/plain; charset=utf-8" });
    expect(await new Response(text.body()).text()).toBe("goodbye");
  });

  it("creates a fresh multipart body without accepting a forged boundary", () => {
    const listing = bodyListing("form-data", { field: "value" });
    const request = materializeListingRequest(listing, {
      body: { field: "new", tags: ["one", "two"] },
    });

    expect(request.headers).not.toHaveProperty("content-type");
    expect(request.body()).toBeInstanceOf(FormData);
    expect(request.body()).not.toBe(request.body());
    expect(() => materializeListingRequest({
      ...listing,
      extensions: {
        bazaar: {
          ...listing.extensions!.bazaar!,
          info: {
            input: {
              type: "http",
              method: "POST",
              bodyType: "form-data",
              body: { field: "value" },
              headers: { "Content-Type": "multipart/form-data; boundary=forged" },
            },
          },
        },
      },
    }, {})).toThrow(ListingInputError);
  });

  it.each(["authorization", "cookie", "host", "content-length", "payment-signature"])(
    "rejects the protected %s header",
    (header) => {
      expect(() => materializeListingRequest(dynamicListing(), {
        headers: { [header]: "untrusted" },
      })).toThrow(ListingInputError);
    },
  );
});

describe("createListingFetch", () => {
  it("uses the one materialized URL and request shape for every invocation", async () => {
    const request = materializeListingRequest(dynamicListing(), {
      pathParams: { city: "San Jose" },
      queryParams: { units: "metric" },
    });
    const seen: Array<{ url: string; method?: string }> = [];
    const fetchLike: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), method: init?.method });
      return new Response(null, { status: 402 });
    };
    const adapted = createListingFetch(request, fetchLike);

    await adapted(request.url, { method: "GET", redirect: "manual" });
    await adapted(request.url, { method: "GET", redirect: "manual" });

    expect(seen).toEqual([
      { url: request.url, method: "GET" },
      { url: request.url, method: "GET" },
    ]);
    await expect(adapted("https://seller.example/different")).rejects.toBeInstanceOf(
      ListingInputError,
    );
    expect(seen).toHaveLength(2);
  });

  it("uses a bodyless HEAD for the unsigned probe and the declared shape only after signing", async () => {
    const request = materializeListingRequest(bodyListing("json", { value: 1 }), {
      body: { value: 2 },
    });
    const seen: Array<{ method?: string; body?: BodyInit | null }> = [];
    const fetchLike: typeof fetch = async (_input, init) => {
      seen.push({ method: init?.method, body: init?.body });
      return new Response(null, { status: 402 });
    };
    const adapted = createListingFetch(request, fetchLike);

    await adapted(request.url, { method: "GET", redirect: "manual" });
    await adapted(request.url, {
      method: "GET",
      redirect: "manual",
      headers: { "PAYMENT-SIGNATURE": "signed" },
    });

    expect(seen[0]).toEqual({ method: "HEAD", body: undefined });
    expect(seen[1]?.method).toBe("POST");
    expect(await new Response(seen[1]?.body).text()).toBe('{"value":2}');
  });
});

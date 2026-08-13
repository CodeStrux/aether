import { describe, expect, it } from "vitest";

import {
  BazaarClient,
  BazaarUpstreamError,
  type BazaarListing,
  type ListingRef,
} from "../src/bazaar-client.js";

const listing = (overrides: Record<string, unknown> = {}) => ({
  resource: "https://seller.example/convert",
  type: "http",
  x402Version: 2,
  accepts: [{
    scheme: "exact",
    network: "stellar:testnet",
    amount: "1000",
    asset: "CPLAY",
    payTo: "GSELLER",
    maxTimeoutSeconds: 60,
    offerExtension: "preserved",
  }],
  lastUpdated: 1_786_538_096,
  lastSettleTx: "a".repeat(64),
  serviceName: "Deterministic FX",
  futureListingField: { retained: true },
  extensions: {
    bazaar: {
      info: {
        input: {
          type: "http",
          method: "GET",
          queryParams: { from: "USD", to: "CRC" },
        },
      },
      schema: { type: "object" },
      futureExtensionField: true,
    },
  },
  ...overrides,
});

const jsonResponse = (value: unknown, status = 200): Response => new Response(
  JSON.stringify(value),
  { status, headers: { "content-type": "application/json" } },
);

const clientFor = (
  responder: (url: URL) => Response | Promise<Response>,
): BazaarClient => new BazaarClient({
  baseUrl: "https://bazaar.example.test/api/",
  fetchLike: async (input) => responder(new URL(String(input))),
  timeoutMs: 1_000,
  maxResponseBytes: 64 * 1024,
});

describe("BazaarClient", () => {
  it.each(["items", "resources"] as const)(
    "accepts a discovery search response using %s",
    async (arrayKey) => {
      const client = clientFor((url) => {
        expect(url.pathname).toBe("/api/discovery/search");
        expect(url.searchParams.get("query")).toBe("deterministic fx");
        expect(url.searchParams.get("network")).toBe("stellar:testnet");
        expect(url.searchParams.get("type")).toBe("http");
        expect(url.searchParams.get("limit")).toBe("5");
        return jsonResponse({
          x402Version: 2,
          [arrayKey]: [listing()],
          partialResults: true,
          pagination: { limit: 5, cursor: "next" },
          futureEnvelopeField: true,
        });
      });

      const result = await client.search({
        query: "deterministic fx",
        network: "stellar:testnet",
        type: "http",
        limit: 5,
      });

      expect(result.items).toHaveLength(1);
      expect(result.partialResults).toBe(true);
      expect(result.pagination).toEqual({ limit: 5, cursor: "next" });
      expect(result.raw.futureEnvelopeField).toBe(true);
      expect(result.items[0]?.futureListingField).toEqual({ retained: true });
      expect(result.items[0]?.accepts[0]?.offerExtension).toBe("preserved");
    },
  );

  it("accepts either timestamp representation and matching dual aliases", async () => {
    const iso = listing({ lastUpdated: "2026-08-12T12:34:56.000Z" });
    const client = clientFor(() => jsonResponse({
      resources: [iso],
      items: [iso],
      partialResults: false,
    }));

    const result = await client.search({ query: "fx" });

    expect(result.items[0]?.lastUpdated).toBe("2026-08-12T12:34:56.000Z");
    expect(result.partialResults).toBe(false);
  });

  it("rejects disagreeing dual aliases instead of selecting one silently", async () => {
    const client = clientFor(() => jsonResponse({
      resources: [listing()],
      items: [listing({ resource: "https://attacker.example/different" })],
    }));

    await expect(client.search({ query: "fx" })).rejects.toBeInstanceOf(BazaarUpstreamError);
  });

  it("builds all seven list filters in a stable order", async () => {
    const client = clientFor((url) => {
      expect(url.pathname).toBe("/api/discovery/resources");
      expect(url.search).toBe(
        "?type=mcp&payTo=GSELLER&scheme=exact&network=stellar%3Atestnet&extensions=bazaar&limit=7&offset=14",
      );
      return jsonResponse({ items: [], pagination: { limit: 7, offset: 14, total: 0 } });
    });

    await client.list({
      type: "mcp",
      payTo: "GSELLER",
      scheme: "exact",
      network: "stellar:testnet",
      extensions: "bazaar",
      limit: 7,
      offset: 14,
    });
  });

  it("parses the supported response without assuming future kind fields", async () => {
    const client = clientFor((url) => {
      expect(url.pathname).toBe("/api/supported");
      return jsonResponse({
        kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", future: true }],
        extensions: ["bazaar"],
        signers: { "stellar:*": ["GFACILITATOR"] },
        future: "retained",
      });
    });

    const result = await client.supported();

    expect(result.kinds[0]).toMatchObject({ scheme: "exact", future: true });
    expect(result.future).toBe("retained");
  });

  it.each([
    ["non-2xx", () => new Response(null, { status: 503 })],
    ["invalid JSON", () => new Response("not-json", { status: 200 })],
    ["invalid schema", () => jsonResponse({ items: [{ resource: 42 }] })],
  ])("maps %s to one typed upstream error", async (_name, response) => {
    const client = clientFor(response);

    await expect(client.list({ limit: 20, offset: 0 })).rejects.toMatchObject({
      name: "BazaarUpstreamError",
      code: "BZR-UPSTREAM",
      message: "Bazaar facilitator was unreachable or returned an invalid response",
    });
  });

  it("resolves a listing by the full public identity and detects anchor drift", async () => {
    const current = listing() as BazaarListing;
    const ref: ListingRef = {
      resource: current.resource,
      network: "stellar:testnet",
      payTo: "GSELLER",
      lastSettleTx: "a".repeat(64),
    };
    const client = clientFor(() => jsonResponse({
      items: [current],
      pagination: { limit: 100, offset: 0, total: 1 },
    }));

    await expect(client.resolveListing(ref)).resolves.toEqual({
      status: "found",
      listing: current,
    });
    await expect(client.resolveListing({ ...ref, lastSettleTx: "b".repeat(64) })).resolves.toEqual({
      status: "stale",
    });
    await expect(client.resolveListing({ ...ref, resource: "https://seller.example/missing" }))
      .resolves.toEqual({ status: "not_found" });
  });
});

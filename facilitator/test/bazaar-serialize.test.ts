import { describe, expect, it } from "vitest";

import {
  serializeListEnvelope,
  serializeListing,
  serializeSearchEnvelope,
} from "../src/bazaar/serialize.js";
import type { ListingRow } from "../src/bazaar/store.js";

const listing = (overrides: Partial<ListingRow> = {}): ListingRow => ({
  id: "ef88368a-d7e9-4119-a79f-82a3e5816952",
  network: "stellar:testnet",
  resourceUrl: "https://seller.example/weather/:city",
  toolName: null,
  payTo: "GSELLER",
  type: "http",
  info: { input: { type: "http", method: "GET", queryParams: { units: "metric" } } },
  inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" },
  routeTemplate: "/weather/:city",
  serviceName: "Weather Atlas",
  description: "Current weather forecasts",
  tags: ["weather", "forecast"],
  iconUrl: "https://icons.example/weather.png",
  mimeType: "application/json",
  paramText: "city units",
  accepts: [{ scheme: "exact", network: "stellar:testnet", payTo: "GSELLER" }],
  lastSettleTx: "a".repeat(64),
  firstSeenAt: new Date("2026-08-01T00:00:00.000Z"),
  lastSeenAt: new Date("2026-08-12T12:34:56.789Z"),
  timesSeen: 2,
  version: 2,
  delistedAt: null,
  ...overrides,
});

describe("Bazaar discovery serialization", () => {
  it("shapes an HTTP listing once with normative time and compatibility metadata", () => {
    expect(serializeListing(listing())).toEqual({
      resource: "https://seller.example/weather/:city",
      type: "http",
      x402Version: 2,
      accepts: [{ scheme: "exact", network: "stellar:testnet", payTo: "GSELLER" }],
      lastUpdated: 1_786_538_096,
      lastSettleTx: "a".repeat(64),
      description: "Current weather forecasts",
      mimeType: "application/json",
      serviceName: "Weather Atlas",
      tags: ["weather", "forecast"],
      iconUrl: "https://icons.example/weather.png",
      metadata: {
        description: "Current weather forecasts",
        mimeType: "application/json",
        serviceName: "Weather Atlas",
        tags: ["weather", "forecast"],
        iconUrl: "https://icons.example/weather.png",
      },
      extensions: {
        bazaar: {
          info: listing().info,
          schema: listing().inputSchema,
          routeTemplate: "/weather/:city",
        },
      },
    });
  });

  it("preserves MCP tuple data in the Bazaar extension without a route template", () => {
    const mcp = serializeListing(listing({
      resourceUrl: "https://tools.example/mcp",
      type: "mcp",
      toolName: "weather_lookup",
      routeTemplate: null,
      info: {
        input: {
          type: "mcp",
          toolName: "weather_lookup",
          transport: "streamable-http",
          inputSchema: { type: "object" },
        },
      },
    }));

    expect(mcp.extensions.bazaar.info).toMatchObject({
      input: { type: "mcp", toolName: "weather_lookup", transport: "streamable-http" },
    });
    expect(mcp.extensions.bazaar).not.toHaveProperty("routeTemplate");
  });

  it("owns list and both-key search envelopes", () => {
    const item = listing();

    expect(serializeListEnvelope([item], { limit: 5, offset: 10, total: 42 })).toMatchObject({
      x402Version: 2,
      items: [expect.objectContaining({ resource: item.resourceUrl })],
      pagination: { limit: 5, offset: 10, total: 42 },
    });
    const search = serializeSearchEnvelope(
      [item],
      { limit: 5, cursor: "next", partialResults: true },
      "both",
    );
    expect(search.resources).toEqual(search.items);
    expect(search).toMatchObject({
      x402Version: 2,
      partialResults: true,
      pagination: { limit: 5, cursor: "next" },
    });
  });
});

import { describe, expect, it, vi } from "vitest";

import {
  catalogOnSettle,
  extractParameterText,
  sanitizeBazaarPayloadForCore,
  validateForVerify,
} from "../src/bazaar/ingest.js";

const requirements = {
  scheme: "exact",
  network: "stellar:testnet",
  amount: "1000",
  asset: "CPLAY",
  payTo: "GSELLER",
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};

const schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    input: {
      type: "object",
      properties: {
        type: { type: "string", const: "http" },
        method: { type: "string", const: "GET" },
        queryParams: {
          type: "object",
          properties: {
            from: { type: "string", description: "Source currency code" },
            to: { type: "string", description: "Destination currency code" },
          },
        },
      },
      required: ["type", "method"],
    },
  },
  required: ["input"],
};

const validPayload = {
  x402Version: 2,
  resource: {
    url: "http://127.0.0.1:8787/convert?from=USD&to=CRC",
    description: "Deterministic currency conversion",
    mimeType: "application/json",
    serviceName: "PLAY FX",
    tags: ["fx", "FX", "currency", "bad\n", "stellar"],
    iconUrl: "https://icons.example/fx.png",
  },
  accepted: requirements,
  payload: { transaction: "opaque" },
  extensions: {
    bazaar: {
      info: {
        input: {
          type: "http",
          method: "GET",
          queryParams: { from: "USD", to: "CRC" },
        },
      },
      schema,
    },
  },
};

describe("Bazaar ingest", () => {
  it("validates on verify without accepting a database dependency", () => {
    expect(validateForVerify(validPayload)).toEqual({ status: "processing" });
  });

  it("reports a machine rejection without throwing when rejection logging is poisoned", async () => {
    const pool = { connect: vi.fn(async () => { throw new Error("poisoned"); }) };
    const payload = structuredClone(validPayload);
    (payload.extensions.bazaar.schema as Record<string, unknown>).$id = "file:///etc/passwd";

    await expect(catalogOnSettle(
      pool as never,
      payload,
      requirements,
      "a".repeat(64),
      { budgetMs: 20 },
    )).resolves.toEqual({
      status: "rejected",
      rejectedReason: "bazaar_schema_external_ref",
    });
  });

  it("returns processing instead of leaking a catalog failure into settlement", async () => {
    const pool = { connect: vi.fn(async () => { throw new Error("poisoned"); }) };

    await expect(catalogOnSettle(
      pool as never,
      validPayload,
      requirements,
      "b".repeat(64),
      { budgetMs: 20 },
    )).resolves.toEqual({ status: "processing" });
  });

  it("does not begin database work when connection acquisition exceeds the budget", async () => {
    vi.useFakeTimers();
    let resolveConnect!: (client: unknown) => void;
    const query = vi.fn(async () => ({ rowCount: 0, rows: [] }));
    const release = vi.fn();
    const pool = {
      connect: vi.fn(() => new Promise((resolve) => { resolveConnect = resolve; })),
    };

    try {
      const outcome = catalogOnSettle(
        pool as never,
        validPayload,
        requirements,
        "d".repeat(64),
        { budgetMs: 20 },
      );
      await vi.advanceTimersByTimeAsync(21);
      await expect(outcome).resolves.toEqual({ status: "processing" });

      resolveConnect({ query, release });
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(query).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes a valid listing and reports success within budget", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const row = {
      id: crypto.randomUUID(), network: requirements.network,
      resourceUrl: "http://127.0.0.1:8787/convert", toolName: null,
      payTo: requirements.payTo, type: "http", info: validPayload.extensions.bazaar.info,
      inputSchema: schema, routeTemplate: null, serviceName: "PLAY FX",
      description: validPayload.resource.description, tags: ["fx", "currency", "stellar"],
      iconUrl: validPayload.resource.iconUrl, mimeType: validPayload.resource.mimeType,
      paramText: "Source currency code Destination currency code", accepts: [requirements],
      lastSettleTx: "c".repeat(64), firstSeenAt: new Date(), lastSeenAt: new Date(),
      timesSeen: 1, version: 1, delistedAt: null,
    };
    const client = {
      async query(sql: string, values?: unknown[]) {
        queries.push({ sql, values });
        if (/insert into resources/i.test(sql)) return { rowCount: 1, rows: [row] };
        return { rowCount: 1, rows: [] };
      },
      release: vi.fn(),
    };
    const pool = { connect: vi.fn(async () => client) };

    await expect(catalogOnSettle(
      pool as never,
      validPayload,
      requirements,
      "c".repeat(64),
      { budgetMs: 100 },
    )).resolves.toEqual({ status: "success" });
    expect(queries.some(({ sql }) => /insert into resources/i.test(sql))).toBe(true);
    expect(queries.some(({ sql }) => /insert into listing_events/i.test(sql))).toBe(true);
    expect(queries.some(({ sql }) => /set local statement_timeout = 100/i.test(sql))).toBe(true);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("schedules lazy embedding only after a listing transaction commits", async () => {
    const events: string[] = [];
    const listing = {
      id: crypto.randomUUID(), network: requirements.network,
      resourceUrl: "http://127.0.0.1:8787/convert", toolName: null,
      payTo: requirements.payTo, type: "http", info: validPayload.extensions.bazaar.info,
      inputSchema: schema, routeTemplate: null, serviceName: "PLAY FX",
      description: validPayload.resource.description, tags: ["fx", "currency"],
      iconUrl: validPayload.resource.iconUrl, mimeType: validPayload.resource.mimeType,
      paramText: "Source currency code", accepts: [requirements],
      lastSettleTx: "f".repeat(64), firstSeenAt: new Date(), lastSeenAt: new Date(),
      timesSeen: 1, version: 1, delistedAt: null,
    };
    const client = {
      async query(sql: string) {
        if (/insert into resources/iu.test(sql)) return { rowCount: 1, rows: [listing] };
        if (/commit/iu.test(sql)) events.push("commit");
        return { rowCount: 1, rows: [] };
      },
      release: vi.fn(),
    };
    const onListing = vi.fn(async () => { events.push("embed"); });

    await expect(catalogOnSettle(
      { connect: vi.fn(async () => client) } as never,
      validPayload,
      requirements,
      "f".repeat(64),
      { budgetMs: 100, onListing },
    )).resolves.toEqual({ status: "success" });
    await vi.waitFor(() => expect(onListing).toHaveBeenCalledWith(listing));
    expect(events).toEqual(["commit", "embed"]);
  });

  it("records an invalid route-template soft drop while using the concrete path", async () => {
    const payload = structuredClone(validPayload);
    payload.resource.tags = ["fx", "currency"];
    Object.assign(payload.extensions.bazaar, { routeTemplate: "/convert/%2e%2e/admin" });
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const client = {
      async query(sql: string, values?: unknown[]) {
        queries.push({ sql, values });
        if (/insert into resources/i.test(sql)) {
          return { rowCount: 1, rows: [{ id: crypto.randomUUID() }] };
        }
        return { rowCount: 1, rows: [] };
      },
      release: vi.fn(),
    };

    await expect(catalogOnSettle(
      { connect: vi.fn(async () => client) } as never,
      payload,
      requirements,
      "e".repeat(64),
      { budgetMs: 100 },
    )).resolves.toEqual({ status: "success" });

    const resourceInsert = queries.find(({ sql }) => /insert into resources/i.test(sql));
    const eventInsert = queries.find(({ sql }) => /insert into listing_events/i.test(sql));
    expect(resourceInsert?.values?.[1]).toBe("http://127.0.0.1:8787/convert");
    expect(resourceInsert?.values?.[7]).toBeNull();
    expect(eventInsert?.values?.[2]).toBe("soft_drop:routeTemplate:invalid");
  });

  it("soft-drops Bazaar metadata before the strict core envelope parser", () => {
    const payload = structuredClone(validPayload);
    payload.resource.serviceName = "Météo";
    payload.resource.tags = ["weather", "WEATHER", "x".repeat(33), "forecast"];
    payload.resource.iconUrl = "https://127.0.0.1/icon.png";

    expect(sanitizeBazaarPayloadForCore(payload)).toMatchObject({
      resource: { tags: ["weather", "forecast"] },
    });
    const resource = (sanitizeBazaarPayloadForCore(payload) as typeof payload).resource;
    expect(resource).not.toHaveProperty("serviceName");
    expect(resource).not.toHaveProperty("iconUrl");
  });

  it("extracts only input parameter descriptions into lexical text", () => {
    const extended = structuredClone(schema);
    (extended.properties as Record<string, unknown>).output = {
      description: "Must not be indexed as a parameter",
    };
    const input = (extended.properties as Record<string, any>).input;
    input.properties.method.description = "Must not index the HTTP discriminator";
    input.properties.queryParams.properties.from.examples = [
      { description: "Must not index example data" },
    ];
    input.properties.queryParams.properties.to.const = {
      description: "Must not index const data",
    };

    expect(extractParameterText(extended)).toBe(
      "Source currency code Destination currency code",
    );
  });

  it("extracts MCP argument descriptions from the tool input schema", () => {
    const mcpInfo = {
      input: {
        type: "mcp" as const,
        toolName: "quote_asset",
        transport: "streamable-http" as const,
        inputSchema: {
          type: "object",
          properties: {
            asset: { type: "string", description: "Asset symbol to quote" },
            depth: { type: "integer", description: "Order-book depth" },
          },
        },
      },
    };

    expect(extractParameterText({
      properties: { input: { properties: { inputSchema: { type: "object" } } } },
    }, mcpInfo)).toBe("Asset symbol to quote Order-book depth");
  });

  it("follows local refs for active HTTP parameters without indexing unused definitions", () => {
    const referenced = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $ref: "#/$defs/envelope",
      $defs: {
        envelope: {
          type: "object",
          properties: { input: { $ref: "#/$defs/input" } },
          required: ["input"],
        },
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", const: "GET" },
            queryParams: { $ref: "#/$defs/query" },
          },
          required: ["type", "method"],
        },
        query: {
          type: "object",
          properties: {
            from: { $ref: "#/$defs/sourceCurrency" },
            to: { type: "string", description: "Referenced destination currency" },
          },
          $defs: {
            unused: { type: "string", description: "Must not index unused definitions" },
          },
        },
        sourceCurrency: {
          type: "string",
          description: "Referenced source currency",
          examples: [{ description: "Must not index annotation data" }],
        },
      },
    };

    expect(extractParameterText(referenced)).toBe(
      "Referenced source currency Referenced destination currency",
    );
  });

  it("follows local refs in an MCP tool input schema", () => {
    const mcpInfo = {
      input: {
        type: "mcp" as const,
        toolName: "quote_asset",
        transport: "streamable-http" as const,
        inputSchema: {
          type: "object",
          properties: { asset: { $ref: "#/$defs/asset" } },
          $defs: {
            asset: { type: "string", description: "Referenced asset symbol" },
            unused: { type: "string", description: "Must not index unused MCP definitions" },
          },
        },
      },
    };

    expect(extractParameterText({}, mcpInfo)).toBe("Referenced asset symbol");
  });
});

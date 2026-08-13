import { describe, expect, it, vi } from "vitest";

import { createApp, type AppEngine, type AppSettlementStore } from "../src/app.js";
import { InvalidDiscoveryCursorError, type BazaarCatalog } from "../src/bazaar/index.js";
import { validateForVerify } from "../src/bazaar/ingest.js";

const requirements = {
  scheme: "exact",
  network: "stellar:testnet",
  amount: "1000",
  asset: "CPLAY",
  payTo: "GSELLER",
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};

const extension = {
  info: {
    input: { type: "http", method: "GET", queryParams: { from: "USD", to: "CRC" } },
  },
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      input: {
        type: "object",
        properties: {
          type: { type: "string", const: "http" },
          method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
          queryParams: { type: "object" },
        },
        required: ["type", "method"],
      },
    },
    required: ["input"],
  },
};

const paymentPayload = {
  x402Version: 2,
  resource: {
    url: "https://seller.example/convert?from=USD&to=CRC",
    description: "Deterministic conversion",
    serviceName: "PLAY FX",
    tags: ["fx", "currency"],
  },
  accepted: requirements,
  payload: { transaction: "opaque" },
  extensions: { bazaar: extension },
};

const body = { x402Version: 2, paymentPayload, paymentRequirements: requirements };

const engine = (): AppEngine => ({
  network: "stellar:testnet",
  verify: vi.fn(async () => ({ isValid: true, payer: "Gbuyer" })),
  settle: vi.fn(async () => ({
    success: true,
    transaction: "a".repeat(64),
    network: "stellar:testnet",
    payer: "Gbuyer",
  })),
  supportedKinds: () => ({ kinds: [], signers: { "stellar:*": [] } }),
  health: async () => ({ rpc: "ok", horizon: "ok", ledgerDrift: 0, channels: [] }),
});

const catalog = (overrides: Partial<BazaarCatalog> = {}): BazaarCatalog => ({
  validate: validateForVerify,
  catalog: vi.fn(async () => ({ status: "success" })),
  list: vi.fn(async (filters) => ({
    x402Version: 2,
    items: [],
    pagination: { limit: filters.limit, offset: filters.offset, total: 0 },
  })),
  search: vi.fn(async (request) => ({
    x402Version: 2,
    resources: [],
    items: [],
    partialResults: false,
    pagination: { limit: request.limit, cursor: null },
  })),
  count: vi.fn(async () => 0),
  ...overrides,
});

const settlementStore = (): AppSettlementStore => ({
  settle: async (_auth, _hash, _network, execute) => execute({
    recordSubmitted: async () => undefined,
    recordTerminal: () => undefined,
    reconcileSubmitted: async () => undefined,
  }),
});

function decodeExtension(response: Response): unknown {
  const header = response.headers.get("extension-responses");
  return header ? JSON.parse(Buffer.from(header, "base64").toString("utf8")) : undefined;
}

function post(path: string, requestBody: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
}

describe("Bazaar app integration", () => {
  it("catalogs the Bazaar extension identically for upto settlement", async () => {
    const selected = engine();
    selected.settle = vi.fn(async () => ({
      success: true,
      transaction: "f".repeat(64),
      network: "stellar:testnet",
      payer: "Gbuyer",
      amount: "37",
    }));
    const selectedCatalog = catalog();
    const uptoAccepted = {
      ...requirements,
      scheme: "upto",
      amount: "100",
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
    const uptoRequirements = { ...uptoAccepted, amount: "37" };
    const uptoPayload = { ...paymentPayload, accepted: uptoAccepted };
    const response = await createApp({
      engines: [selected],
      catalog: selectedCatalog,
      settlementStore: settlementStore(),
      replayKey: () => "auth",
    }).fetch(post("/settle", {
      x402Version: 2,
      paymentPayload: uptoPayload,
      paymentRequirements: uptoRequirements,
    }));

    await expect(response.json()).resolves.toMatchObject({ success: true, amount: "37" });
    expect(selectedCatalog.catalog).toHaveBeenCalledWith(
      uptoPayload,
      uptoRequirements,
      "f".repeat(64),
    );
  });

  it("validates on verify, writes nothing, and reports processing", async () => {
    const selectedCatalog = catalog();
    const response = await createApp({ engines: [engine()], catalog: selectedCatalog }).fetch(
      post("/verify", body),
    );

    expect(response.status).toBe(200);
    expect(decodeExtension(response)).toEqual({ bazaar: { status: "processing" } });
    expect(selectedCatalog.catalog).not.toHaveBeenCalled();
  });

  it("soft-drops metadata before core parsing and settles the original Bazaar declaration", async () => {
    const selected = engine();
    const selectedCatalog = catalog();
    const hostile = structuredClone(paymentPayload);
    hostile.resource.serviceName = "Météo";
    hostile.resource.tags = ["fx", "FX", "x".repeat(33), "currency"];
    Object.assign(hostile.resource, { iconUrl: "https://127.0.0.1/icon.png" });
    const response = await createApp({
      engines: [selected],
      catalog: selectedCatalog,
      settlementStore: settlementStore(),
      replayKey: () => "auth",
    }).fetch(post("/settle", { ...body, paymentPayload: hostile }));

    expect((await response.clone().json() as Record<string, unknown>).success).toBe(true);
    const enginePayload = vi.mocked(selected.verify).mock.calls[0][0] as typeof hostile;
    expect(enginePayload.resource).toEqual({
      url: hostile.resource.url,
      description: hostile.resource.description,
      tags: ["fx", "currency"],
    });
    expect(selectedCatalog.catalog).toHaveBeenCalledWith(
      hostile,
      requirements,
      "a".repeat(64),
    );
    expect(decodeExtension(response)).toEqual({ bazaar: { status: "success" } });
  });

  it("does not let poisoned ingest change a successful settlement response", async () => {
    const selectedCatalog = catalog({
      catalog: vi.fn(async () => { throw new Error("poisoned"); }),
    });
    const response = await createApp({
      engines: [engine()],
      catalog: selectedCatalog,
      settlementStore: settlementStore(),
      replayKey: () => "auth",
    }).fetch(post("/settle", body));

    await expect(response.clone().json()).resolves.toMatchObject({
      success: true,
      transaction: "a".repeat(64),
    });
    expect(decodeExtension(response)).toEqual({ bazaar: { status: "processing" } });
  });

  it("never catalogs a verifier-rejected payment", async () => {
    const selectedCatalog = catalog();
    const selected = engine();
    selected.verify = vi.fn(async () => ({
      isValid: false,
      invalidReason: "invalid_payment_payload",
    }));
    const response = await createApp({
      engines: [selected],
      catalog: selectedCatalog,
      settlementStore: settlementStore(),
      replayKey: () => "auth",
    }).fetch(post("/settle", body));

    await expect(response.clone().json()).resolves.toMatchObject({ success: false });
    expect(selectedCatalog.catalog).not.toHaveBeenCalled();
    expect(decodeExtension(response)).toEqual({ bazaar: { status: "processing" } });
  });

  it("never catalogs an unsuccessful settlement", async () => {
    const selectedCatalog = catalog();
    const selected = engine();
    selected.settle = vi.fn(async () => ({
      success: false,
      errorReason: "settlement_failed",
      network: "stellar:testnet",
    }));
    const response = await createApp({
      engines: [selected],
      catalog: selectedCatalog,
      settlementStore: settlementStore(),
      replayKey: () => "auth",
    }).fetch(post("/settle", body));

    await expect(response.clone().json()).resolves.toMatchObject({ success: false });
    expect(selectedCatalog.catalog).not.toHaveBeenCalled();
    expect(decodeExtension(response)).toEqual({ bazaar: { status: "processing" } });
  });

  it("self-heals catalog writes on a completed replay", async () => {
    const selectedCatalog = catalog();
    const recorded = {
      success: true,
      transaction: "b".repeat(64),
      network: "stellar:testnet",
      payer: "Gbuyer",
    };
    const response = await createApp({
      engines: [engine()],
      catalog: selectedCatalog,
      settlementStore: {
        lookup: async () => ({ state: "completed", response: recorded }),
        settle: vi.fn(),
      },
      replayKey: () => "auth",
    }).fetch(post("/settle", body));

    await expect(response.json()).resolves.toEqual(recorded);
    expect(selectedCatalog.catalog).toHaveBeenCalledWith(
      paymentPayload,
      requirements,
      "b".repeat(64),
    );
  });

  it("reports invalid Bazaar metadata without refusing the payment", async () => {
    const invalid = structuredClone(paymentPayload);
    (invalid.extensions.bazaar.schema as Record<string, unknown>).$id = "file:///etc/passwd";
    const selectedCatalog = catalog({
      catalog: vi.fn(async () => ({
        status: "rejected",
        rejectedReason: "bazaar_schema_external_ref",
      })),
    });
    const response = await createApp({
      engines: [engine()],
      catalog: selectedCatalog,
      settlementStore: settlementStore(),
      replayKey: () => "auth",
    }).fetch(post("/settle", { ...body, paymentPayload: invalid }));

    expect((await response.clone().json() as Record<string, unknown>).success).toBe(true);
    expect(decodeExtension(response)).toEqual({
      bazaar: { status: "rejected", rejectedReason: "bazaar_schema_external_ref" },
    });
  });

  it("serves list filters with spec pagination", async () => {
    const selectedCatalog = catalog();
    const response = await createApp({ catalog: selectedCatalog }).request(
      "/discovery/resources?type=mcp&payTo=GSELLER&scheme=exact&network=stellar%3Atestnet&extensions=bazaar&limit=5&offset=10",
    );

    expect(response.status).toBe(200);
    expect(selectedCatalog.list).toHaveBeenCalledWith({
      type: "mcp",
      payTo: "GSELLER",
      scheme: "exact",
      network: "stellar:testnet",
      extensions: "bazaar",
      limit: 5,
      offset: 10,
    });
  });

  it.each([
    ["/discovery/resources?limit=0", "invalid_discovery_limit"],
    ["/discovery/resources?limit=101", "invalid_discovery_limit"],
    ["/discovery/resources?offset=-1", "invalid_discovery_offset"],
    ["/discovery/resources?type=ftp", "invalid_discovery_filter"],
    ["/discovery/search", "invalid_discovery_query"],
    ["/discovery/search?query=%20%20", "invalid_discovery_query"],
    ["/discovery/search?query=weather%00forecast", "invalid_discovery_query"],
  ])("hard-refuses invalid discovery request %s", async (path, errorReason) => {
    const response = await createApp({ catalog: catalog() }).request(path);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ errorReason });
  });

  it("maps a malformed opaque cursor to its registered reason", async () => {
    const response = await createApp({
      catalog: catalog({
        search: async () => { throw new InvalidDiscoveryCursorError(); },
      }),
    }).request("/discovery/search?query=weather&cursor=not-base64-json");

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ errorReason: "invalid_discovery_cursor" });
  });

  it("serves search filters and both array keys", async () => {
    const selectedCatalog = catalog();
    const response = await createApp({ catalog: selectedCatalog }).request(
      "/discovery/search?query=weather&type=http&limit=3",
    );

    expect(response.status).toBe(200);
    const result = await response.json() as Record<string, unknown>;
    expect(result.resources).toEqual(result.items);
    expect(selectedCatalog.search).toHaveBeenCalledWith({ query: "weather", type: "http", limit: 3 });
  });

  it("adds the catalog count to health and degrades on a count failure", async () => {
    const healthy = await createApp({ catalog: catalog({ count: async () => 7 }) }).request("/health");
    await expect(healthy.json()).resolves.toMatchObject({ status: "ok", catalog: { listings: 7 } });

    const failed = await createApp({
      catalog: catalog({ count: async () => { throw new Error("database unavailable"); } }),
    }).request("/health");
    await expect(failed.json()).resolves.toMatchObject({
      status: "degraded",
      catalog: { listings: 0 },
    });
  });
});

import { describe, expect, it, vi } from "vitest";

import {
  HEADERS,
  MemoryWindowStore,
  encodePaymentRequired,
  encodeSettlementResponse,
  type PolicyConfig,
  type Signer,
} from "x402-stellar-kit";

import type { BazaarListing, ListingRef } from "../src/bazaar-client.js";
import { publicResourceFetch } from "../src/resource-fetch.js";
import {
  createToolDefinitions,
  toolsForPosture,
  type ToolContext,
} from "../src/tools.js";

const resource = "https://seller.example/convert";
const payableUrl = "https://seller.example/convert?from=USD&to=CRC";
const requirement = {
  scheme: "exact" as const,
  network: "stellar:testnet",
  amount: "1000",
  asset: "CPLAY",
  payTo: "GSELLER",
  maxTimeoutSeconds: 60,
};

const listing = (overrides: Partial<BazaarListing> = {}): BazaarListing => ({
  resource,
  type: "http",
  x402Version: 2,
  accepts: [requirement],
  lastUpdated: 1_786_538_096,
  lastSettleTx: "a".repeat(64),
  serviceName: "Deterministic FX",
  description: "Foreign-exchange quote",
  tags: ["fx", "quote"],
  extensions: {
    bazaar: {
      info: {
        input: {
          type: "http",
          method: "GET",
          queryParams: { from: "USD", to: "CRC" },
        },
        output: { type: "json" },
      },
      schema: {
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
                  from: { type: "string" },
                  to: { type: "string" },
                },
                required: ["from", "to"],
                additionalProperties: false,
              },
            },
            required: ["type", "method", "queryParams"],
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

const ref: ListingRef = {
  resource,
  network: "stellar:testnet",
  payTo: "GSELLER",
  lastSettleTx: "a".repeat(64),
};

const policy = (overrides: Partial<PolicyConfig> = {}): PolicyConfig => ({
  allowedNetworks: ["stellar:testnet"],
  originAllowlist: "DISABLED",
  payToAllowlist: "DISABLED",
  assetAllowlist: "DISABLED",
  maxPaymentUnits: 1_000n,
  windowCapUnits: 5_000n,
  windowSeconds: 3_600,
  maxTimeoutSeconds: 60,
  autoApproveMaxUnits: 1_000n,
  ...overrides,
});

const signer = (hooks: { sign?: () => void; verify?: () => void } = {}): Signer => ({
  address: () => "GPAYER",
  async sign() {
    hooks.sign?.();
    return { transaction: "signed-transaction" };
  },
  async verifyBinding() {
    hooks.verify?.();
  },
});

const contextFor = (options: Readonly<{
  current?: BazaarListing;
  fetchLike?: typeof fetch;
  signer?: Signer;
  policy?: PolicyConfig;
  resolve?: "found" | "not_found" | "stale";
}> = {}): ToolContext => {
  const current = options.current ?? listing();
  const resolution = options.resolve ?? "found";
  return {
    bazaar: {
      async search() {
        return {
          items: [current],
          partialResults: true,
          pagination: { limit: 10, cursor: null },
          raw: { resources: [current], partialResults: true },
        };
      },
      async list() {
        return {
          items: [current],
          partialResults: false,
          pagination: { limit: 20, offset: 0, total: 1 },
          raw: { items: [current] },
        };
      },
      async resolveListing() {
        return resolution === "found"
          ? { status: "found" as const, listing: current }
          : { status: resolution } as const;
      },
      async supported() {
        return { kinds: [], extensions: ["bazaar"] };
      },
    },
    payer: {
      signer: options.signer ?? signer(),
      policy: options.policy ?? policy(),
      window: new MemoryWindowStore(3_600),
      fetchLike: options.fetchLike ?? (async () => {
        throw new Error("unexpected resource fetch");
      }),
      now: () => 1_786_538_096_000,
    },
  };
};

const tool = (name: string, context: ToolContext) => {
  const found = createToolDefinitions(context).find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};

const challenge = () => encodePaymentRequired({
  x402Version: 2,
  resource: { url: payableUrl, description: "FX" },
  accepts: [requirement],
  extensions: { bazaar: { status: "declared" } },
});

describe("tool posture", () => {
  it("registers all tools in stdio and discovery-only tools in HTTP", () => {
    const definitions = createToolDefinitions(contextFor());

    expect(toolsForPosture(definitions, "stdio").map(({ name }) => name)).toEqual([
      "bazaar_search",
      "bazaar_list_resources",
      "x402_quote",
      "bazaar_call",
      "x402_budget_status",
    ]);
    expect(toolsForPosture(definitions, "http").map(({ name }) => name)).toEqual([
      "bazaar_search",
      "bazaar_list_resources",
    ]);
  });

  it("states the locked payment boundary and unattended-cap warning in bazaar_call", () => {
    const description = tool("bazaar_call", contextFor()).description;

    expect(description).toContain(
      "the payment binds the URL and the transfer; the method and body are schema-validated but not payment-bound",
    );
    expect(description).toContain("set caps as if nobody is watching");
    expect(description).toContain("blocks private/special-use network targets");
  });

  it("describes quote's non-mutating probe posture", () => {
    expect(tool("x402_quote", contextFor()).description).toContain(
      "the unsigned quote uses a bodyless HEAD",
    );
  });
});

describe("discovery tools", () => {
  it("projects price, payee, last seen, settlement anchor, and partialResults", async () => {
    const result = await tool("bazaar_search", contextFor()).handler({
      query: "deterministic fx",
      network: "stellar:testnet",
      type: "http",
      limit: 10,
    });

    expect(result.structuredContent).toMatchObject({
      status: "ok",
      query: "deterministic fx",
      partialResults: true,
      listings: [{
        resource,
        type: "http",
        payTo: "GSELLER",
        price: {
          scheme: "exact",
          network: "stellar:testnet",
          amountUnits: "1000",
          asset: "CPLAY",
        },
        lastSeen: "2026-08-12T12:34:56.000Z",
        lastSettleTx: "a".repeat(64),
        listingRef: ref,
      }],
    });
    expect(result.content[0]).toMatchObject({
      type: "text",
      _meta: { "x402/trust": "untrusted-remote-data" },
    });
  });

  it("returns MCP connection info from discovery", async () => {
    const mcp = listing({
      resource: "https://tools.example/mcp",
      type: "mcp",
      extensions: {
        bazaar: {
          info: {
            input: {
              type: "mcp",
              toolName: "quote_asset",
              transport: "streamable-http",
              inputSchema: { type: "object" },
            },
          },
          schema: { type: "object" },
        },
      },
    });
    const result = await tool("bazaar_search", contextFor({ current: mcp })).handler({
      query: "asset quote",
    });

    expect(result.structuredContent).toMatchObject({
      listings: [{
        type: "mcp",
        connection: {
          toolName: "quote_asset",
          transport: "streamable-http",
          inputSchema: { type: "object" },
        },
      }],
    });
  });
});

describe("quote and call tools", () => {
  it("refuses schema-invalid call input before any resource request", async () => {
    const fetchLike = vi.fn<typeof fetch>();
    const result = await tool("bazaar_call", contextFor({ fetchLike })).handler({
      listing: ref,
      input: { queryParams: { from: "USD" } },
    });

    expect(result.structuredContent).toEqual({
      status: "refused",
      code: "BZR-INPUT-MISMATCH",
      reason: expect.any(String),
      retryable: false,
    });
    expect(fetchLike).not.toHaveBeenCalled();
  });

  it("refuses MCP listings before any resource request", async () => {
    const fetchLike = vi.fn<typeof fetch>();
    const mcp = listing({
      type: "mcp",
      extensions: {
        bazaar: {
          info: {
            input: {
              type: "mcp",
              toolName: "quote_asset",
              transport: "streamable-http",
              inputSchema: { type: "object" },
            },
          },
          schema: { type: "object" },
        },
      },
    });
    const result = await tool("bazaar_call", contextFor({ current: mcp, fetchLike })).handler({
      listing: ref,
      input: {},
    });

    expect(result.structuredContent).toMatchObject({
      status: "refused",
      code: "BZR-TYPE-UNSUPPORTED",
      retryable: false,
    });
    expect(fetchLike).not.toHaveBeenCalled();
  });

  it("refuses a private catalog target before dialing or signing", async () => {
    const request = vi.fn();
    let signCalls = 0;
    const privateResource = "https://169.254.169.254/convert";
    const result = await tool("bazaar_call", contextFor({
      current: listing({ resource: privateResource }),
      fetchLike: publicResourceFetch({
        allowedPrivateHosts: [],
        httpRequest: request as never,
        httpsRequest: request as never,
      }),
      signer: signer({ sign: () => { signCalls += 1; } }),
    })).handler({
      listing: { ...ref, resource: privateResource },
      input: { queryParams: { from: "USD", to: "CRC" } },
    });

    expect(result.structuredContent).toMatchObject({
      status: "refused",
      code: "BZR-UPSTREAM",
      retryable: false,
    });
    expect(request).not.toHaveBeenCalled();
    expect(signCalls).toBe(0);
  });

  it("quotes a fresh live intent without signing or sending a payment", async () => {
    let signCalls = 0;
    const seen: Array<{ url: string; signature: string | null }> = [];
    const fetchLike: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), signature: headers.get(HEADERS.paymentSignature) });
      return new Response(null, {
        status: 402,
        headers: { [HEADERS.paymentRequired]: challenge() },
      });
    };
    const result = await tool("x402_quote", contextFor({
      fetchLike,
      signer: signer({ sign: () => { signCalls += 1; } }),
    })).handler({
      listing: ref,
      input: { queryParams: { from: "USD", to: "CRC" } },
    });

    expect(result.structuredContent).toMatchObject({
      outcome: "intent",
      intent: {
        network: "stellar:testnet",
        scheme: "exact",
        asset: "CPLAY",
        payTo: "GSELLER",
        amountUnits: "1000",
        resourceUrl: payableUrl,
        maxTimeoutSeconds: 60,
      },
      intentHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(signCalls).toBe(0);
    expect(seen).toEqual([{ url: payableUrl, signature: null }]);
  });

  it("pays through the kit with a byte-identical URL and returns labeled remote data", async () => {
    const seen: Array<{ url: string; method?: string; paid: boolean }> = [];
    const fetchLike: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const paid = headers.has(HEADERS.paymentSignature);
      seen.push({ url: String(input), method: init?.method, paid });
      if (!paid) {
        return new Response(null, {
          status: 402,
          headers: { [HEADERS.paymentRequired]: challenge() },
        });
      }
      return new Response('{"rate":"512.34"}', {
        status: 200,
        headers: {
          [HEADERS.paymentResponse]: encodeSettlementResponse({
            success: true,
            transaction: "c".repeat(64),
            network: "stellar:testnet",
            payer: "GPAYER",
          }),
          "content-type": "application/json",
        },
      });
    };
    const result = await tool("bazaar_call", contextFor({ fetchLike })).handler({
      listing: ref,
      input: { queryParams: { from: "USD", to: "CRC" } },
    });

    expect(seen).toEqual([
      { url: payableUrl, method: "GET", paid: false },
      { url: payableUrl, method: "GET", paid: true },
    ]);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      outcome: "paid",
      settlement: {
        success: true,
        transaction: "c".repeat(64),
        network: "stellar:testnet",
        payer: "GPAYER",
      },
      remoteContent: { contentIndex: 1, trust: "untrusted-remote-data" },
    });
    expect(result.content[1]).toMatchObject({
      type: "resource",
      resource: {
        uri: payableUrl,
        text: '{"rate":"512.34"}',
        _meta: { "x402/trust": "untrusted-remote-data" },
      },
    });
  });

  it("passes a kit policy denial through unchanged", async () => {
    const fetchLike: typeof fetch = async () => new Response(null, {
      status: 402,
      headers: { [HEADERS.paymentRequired]: challenge() },
    });
    const result = await tool("bazaar_call", contextFor({
      fetchLike,
      policy: policy({ maxPaymentUnits: 999n }),
    })).handler({
      listing: ref,
      input: { queryParams: { from: "USD", to: "CRC" } },
    });

    expect(result.structuredContent).toMatchObject({
      status: "refused",
      code: "POL-MAX",
      retryable: false,
    });
  });

  it("refuses a live payment requirement that drifted from the anchored listing before signing", async () => {
    let signCalls = 0;
    const drifted = encodePaymentRequired({
      x402Version: 2,
      resource: { url: payableUrl, description: "FX" },
      accepts: [{ ...requirement, amount: "1001" }],
    });
    const fetchLike: typeof fetch = async () => new Response(null, {
      status: 402,
      headers: { [HEADERS.paymentRequired]: drifted },
    });
    const result = await tool("bazaar_call", contextFor({
      fetchLike,
      signer: signer({ sign: () => { signCalls += 1; } }),
    })).handler({
      listing: ref,
      input: { queryParams: { from: "USD", to: "CRC" } },
    });

    expect(result.structuredContent).toMatchObject({
      status: "refused",
      code: "BZR-STALE",
      retryable: false,
    });
    expect(signCalls).toBe(0);
  });

  it("returns post-transmission uncertainty as isError and never as a thrown retry signal", async () => {
    let calls = 0;
    const fetchLike: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(null, {
          status: 402,
          headers: { [HEADERS.paymentRequired]: challenge() },
        });
      }
      throw new Error("connection lost after bytes left");
    };
    const result = await tool("bazaar_call", contextFor({ fetchLike })).handler({
      listing: ref,
      input: { queryParams: { from: "USD", to: "CRC" } },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: "indeterminate",
      transmitted: true,
      intentHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(result.structuredContent).not.toHaveProperty("code");
  });
});

describe("budget status", () => {
  it("reports the shared rolling-window readout without changing policy", async () => {
    const context = contextFor();
    await context.payer!.window.reserve(
      "indeterminate-1",
      250n,
      context.payer!.now(),
      "d".repeat(64),
      context.payer!.policy.windowCapUnits,
    );
    await context.payer!.window.markIndeterminate("indeterminate-1");

    const result = await tool("x402_budget_status", context).handler({});

    expect(result.structuredContent).toMatchObject({
      outcome: "budget",
      windowCapUnits: "5000",
      spentUnits: "250",
      remainingUnits: "4750",
      windowSeconds: 3600,
      indeterminate: [{
        id: "indeterminate-1",
        units: "250",
        intentHash: "d".repeat(64),
      }],
    });
  });
});

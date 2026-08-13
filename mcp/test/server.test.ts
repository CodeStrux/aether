import { createHash, timingSafeEqual } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { McpConfig } from "../src/config.js";
import {
  constantTimeTokenAccepted,
  createHttpApp,
  createMcpServer,
} from "../src/server.js";
import type { ToolContext } from "../src/tools.js";

const context: ToolContext = {
  bazaar: {
    async search() {
      return { items: [], partialResults: false, raw: { items: [] } };
    },
    async list() {
      return { items: [], partialResults: false, raw: { items: [] } };
    },
    async resolveListing() {
      return { status: "not_found" };
    },
    async supported() {
      return { kinds: [], extensions: ["bazaar"] };
    },
  },
};

const token = "test-only-bearer-value";
const tokenHash = createHash("sha256").update(token).digest("hex");

const httpConfig = (overrides: Partial<McpConfig> = {}): McpConfig => ({
  transport: "http",
  bazaarBaseUrl: "http://127.0.0.1:8402/",
  httpPort: 8403,
  httpHost: "127.0.0.1",
  publicBaseUrl: "https://mcp.example.test/",
  requireToken: true,
  tokenHashes: [tokenHash],
  rateLimitPerMinute: 120,
  rateLimitWindowSeconds: 60,
  requestTimeoutMs: 30_000,
  maxResponseBytes: 1_048_576,
  maxRequestBytes: 262_144,
  ...overrides,
});

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function listedNames(posture: "stdio" | "http"): Promise<string[]> {
  const server = createMcpServer(context, posture);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  clients.push(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return (await client.listTools()).tools.map(({ name }) => name);
}

describe("MCP posture partition", () => {
  it("exposes all local tools through the actual stdio-style SDK server", async () => {
    expect(await listedNames("stdio")).toEqual([
      "bazaar_search",
      "bazaar_list_resources",
      "x402_quote",
      "bazaar_call",
      "x402_budget_status",
    ]);
  });

  it("omits every non-discovery tool from the actual hosted tools/list", async () => {
    expect(await listedNames("http")).toEqual([
      "bazaar_search",
      "bazaar_list_resources",
    ]);
  });
});

describe("hosted bearer authentication", () => {
  it("hashes the presented token and compares every configured digest in constant time", () => {
    const compare = vi.fn((left: NodeJS.ArrayBufferView, right: NodeJS.ArrayBufferView) =>
      timingSafeEqual(left, right));

    expect(constantTimeTokenAccepted(token, ["0".repeat(64), tokenHash], compare)).toBe(true);
    expect(compare).toHaveBeenCalledTimes(2);
    expect(compare.mock.calls.every(([left, right]) => left.byteLength === right.byteLength)).toBe(true);
  });

  it("returns 401 for missing and bad tokens, while a good token reaches MCP", async () => {
    const app = createHttpApp({
      context,
      config: httpConfig(),
      skill: "# Bazaar skill\n",
    });
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    });
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };

    const missing = await app.request("http://localhost/mcp", {
      method: "POST",
      headers,
      body,
    });
    const bad = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...headers, authorization: "Bearer wrong" },
      body,
    });
    const good = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${token}` },
      body,
    });

    expect(missing.status).toBe(401);
    expect(bad.status).toBe(401);
    expect(await missing.text()).not.toContain(token);
    expect(await bad.text()).not.toContain("wrong");
    expect(good.status).toBe(200);
    expect(await good.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "x402-stellar-bazaar-mcp" } },
    });
  });

  it("publishes only hosted discovery tools and serves the skill without auth", async () => {
    const app = createHttpApp({
      context,
      config: httpConfig(),
      skill: "# Bazaar skill\nBZR-TYPE-UNSUPPORTED\n",
    });

    const manifestResponse = await app.request("http://localhost/.well-known/x402-mcp");
    const skillResponse = await app.request("http://localhost/skill");
    const healthResponse = await app.request("http://localhost/health");
    const manifest = await manifestResponse.json() as { tools: Array<{ name: string }> };

    expect(manifest.tools.map(({ name }) => name)).toEqual([
      "bazaar_search",
      "bazaar_list_resources",
    ]);
    expect((manifest as unknown as { endpoint: string }).endpoint).toBe(
      "https://mcp.example.test/mcp",
    );
    expect(skillResponse.status).toBe(200);
    expect(await skillResponse.text()).toContain("BZR-TYPE-UNSUPPORTED");
    expect(await healthResponse.json()).toEqual({ status: "ok" });
  });

  it("returns the discovery-only partition from a real streamable-HTTP tools/list", async () => {
    const app = createHttpApp({
      context,
      config: httpConfig(),
      skill: "# skill\n",
    });
    const response = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const body = await response.json() as {
      result: { tools: Array<{ name: string }> };
    };

    expect(response.status).toBe(200);
    expect(body.result.tools.map(({ name }) => name)).toEqual([
      "bazaar_search",
      "bazaar_list_resources",
    ]);
  });

  it("rejects an oversized request before MCP parses it", async () => {
    const app = createHttpApp({
      context,
      config: httpConfig({ maxRequestBytes: 8 }),
      skill: "# skill\n",
    });
    const response = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{\"too\":\"large\"}",
    });

    expect(response.status).toBe(413);
  });
});

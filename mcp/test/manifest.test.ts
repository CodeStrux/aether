import { describe, expect, it } from "vitest";

import {
  McpManifestSchema,
  x402StellarBazaarManifest,
} from "../src/manifest.js";

describe("x402StellarBazaarManifest", () => {
  it("produces a manifest accepted by the schema", () => {
    const manifest = x402StellarBazaarManifest("https://example.test", {
      tools: [{ name: "bazaar_search", description: "Searches without spending." }],
      requireToken: true,
      limits: { rateLimitPerMinute: 12, spendingTools: false },
    });

    expect(McpManifestSchema.parse(manifest)).toEqual(manifest);
    expect(manifest).toMatchObject({
      endpoint: "https://example.test/mcp",
      skill: "https://example.test/skill",
      tools: [{ name: "bazaar_search" }],
      authentication: { scheme: "bearer" },
      limits: { spendingTools: false },
    });
  });

  it("rejects an unsupported transport", () => {
    const manifest = x402StellarBazaarManifest("https://example.test");

    expect(
      McpManifestSchema.safeParse({ ...manifest, transport: "websocket" }).success,
    ).toBe(false);
  });
});

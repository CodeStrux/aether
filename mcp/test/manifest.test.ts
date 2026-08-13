import { describe, expect, it } from "vitest";

import {
  McpManifestSchema,
  x402StellarBazaarManifest,
} from "../src/manifest.js";

describe("x402StellarBazaarManifest", () => {
  it("produces a manifest accepted by the schema", () => {
    const manifest = x402StellarBazaarManifest("https://example.test");

    expect(McpManifestSchema.parse(manifest)).toEqual(manifest);
  });

  it("rejects an unsupported transport", () => {
    const manifest = x402StellarBazaarManifest("https://example.test");

    expect(
      McpManifestSchema.safeParse({ ...manifest, transport: "websocket" }).success,
    ).toBe(false);
  });
});

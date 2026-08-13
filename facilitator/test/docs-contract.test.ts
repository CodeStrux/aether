import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const docsDirectory = resolve(import.meta.dirname, "..", "..", "docs");
const guide = (name: string) => readFile(resolve(docsDirectory, name), "utf8");

describe("role guide contracts", () => {
  it.each(["sellers.md", "agents.md", "operator.md"])(
    "%s opens with an outcome and live evidence",
    async (name) => {
      const content = await guide(name);
      expect(content.slice(0, 600).toLowerCase()).toContain("what you'll have at the end");
      expect(content.slice(0, 600)).toContain("[live evidence](./evidence.md)");
    },
  );

  it("takes sellers through the package, declaration, verification, payment, and catalog", async () => {
    const content = await guide("sellers.md");
    expect(content).toContain("@codestrux/aether-seller-kit");
    expect(content).toContain("file:../../seller-kit");
    expect(content).toContain("withDiscovery");
    expect(content).toContain("npm run verify");
    expect(content).toContain("e2e/local-flow.ts");
    expect(content).toContain("/discovery/search");
    expect(content).not.toContain('from "./discovery.ts"');
  });

  it("takes agents through all harnesses, quote-before-pay caps, and refusals", async () => {
    const content = await guide("agents.md");
    for (const marker of [
      "Claude Code", "Claude Desktop", "Cursor", "VS Code",
      "bazaar_search", "x402_quote", "bazaar_call",
      "X402_MAX_PAYMENT_UNITS", "X402_WINDOW_CAP_UNITS",
      "X402_WINDOW_SECONDS", "X402_AUTO_APPROVE_MAX_UNITS",
      "BZR-STALE", "POL-WINDOW", 'outcome: "indeterminate"',
    ]) expect(content).toContain(marker);
  });

  it("takes operators through configuration, channels, monitoring, scale, and rollback", async () => {
    const content = await guide("operator.md");
    for (const marker of [
      "scripts/dev-stack.sh up", "DATABASE_URL", "STELLAR_TESTNET_CHANNEL_SECRETS",
      "SEARCH_RERANK", "OPENROUTER_API_KEY", "SEARCH_RERANK_MODEL",
      "SEARCH_RERANK_TIMEOUT_MS", "SEARCH_RERANK_BACKFILL_TIMEOUT_MS",
      "SEARCH_RERANK_MIN_QUERY_WORDS", "/health", "/status", "pg_dump", "pg_restore",
      "single instance", "resource_embeddings",
    ]) expect(content).toContain(marker);
  });
});

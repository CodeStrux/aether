import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import { recordMcpEvidence } from "../../e2e/mcp-flow.ts";

describe("MCP flow evidence", () => {
  it("requires a settlement hash and records a successful flow only once", async () => {
    const path = join(tmpdir(), `mcp-flow-evidence-${process.pid}-${Date.now()}.md`);
    await writeFile(path, "# evidence\n", "utf8");
    const hash = "e".repeat(64);

    await expect(recordMcpEvidence("not-a-hash", path)).rejects.toThrow(/settlement hash/u);
    await recordMcpEvidence(hash, path, new Date("2026-08-12T00:00:00Z"));
    await recordMcpEvidence(hash, path, new Date("2026-08-13T00:00:00Z"));

    const content = await readFile(path, "utf8");
    expect(content.match(/mcp-flow/gu)).toHaveLength(1);
    expect(content).toContain(
      `2026-08-12 | stellar:testnet | exact | settled \`${hash}\` | \`mcp-flow\``,
    );
  });
});

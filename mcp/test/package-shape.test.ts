import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("published package shape", () => {
  it("stays private while declaring the final binary and file allowlist", () => {
    const packageJson = JSON.parse(
      readFileSync(join(packageRoot, "package.json"), "utf8"),
    ) as Record<string, unknown>;

    expect(packageJson.private).toBe(true);
    expect(packageJson.bin).toEqual({
      "x402-stellar-bazaar-mcp": "dist/main.js",
    });
    expect(packageJson.files).toEqual(["dist", "README.md", "SKILL.md"]);
  });

  it("ships README connection guidance for every required harness", () => {
    const readme = readFileSync(join(packageRoot, "README.md"), "utf8");

    for (const harness of ["Claude Code", "Claude Desktop", "Cursor", "VS Code"]) {
      expect(readme).toContain(harness);
    }
    expect(readme).not.toMatch(/S[A-Z2-7]{55}/u);
  });
});

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("published package shape", () => {
  it("is publishable with the Aether identity and restricted file allowlist", () => {
    const packageJson = JSON.parse(
      readFileSync(join(packageRoot, "package.json"), "utf8"),
    ) as Record<string, unknown>;

    expect(packageJson).toMatchObject({
      name: "@codestrux/aether-mcp",
      version: "0.1.0",
      license: "Apache-2.0",
      repository: "https://github.com/CodeStrux/aether",
      homepage: "https://aether.codestrux.tech",
      keywords: ["x402", "stellar", "facilitator", "bazaar", "payments", "mcp"],
    });
    expect(packageJson).not.toHaveProperty("private");
    expect(packageJson.bin).toEqual({
      "aether-mcp": "dist/main.js",
    });
    expect(packageJson.files).toEqual(["dist", "README.md", "LICENSE"]);
  });

  it("ships README connection guidance for every required harness", () => {
    const readme = readFileSync(join(packageRoot, "README.md"), "utf8");

    for (const harness of ["Claude Code", "Claude Desktop", "Cursor", "VS Code"]) {
      expect(readme).toContain(harness);
    }
    expect(readme).not.toMatch(/S[A-Z2-7]{55}/u);
  });
});

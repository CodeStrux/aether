import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("package shape", () => {
  it("is publishable without a facilitator runtime dependency", async () => {
    const metadata = JSON.parse(
      await readFile(resolve(packageDirectory, "package.json"), "utf8"),
    ) as any;

    expect(metadata).toMatchObject({
      name: "@codestrux/aether-seller-kit",
      version: "0.1.0",
      license: "Apache-2.0",
      repository: "https://github.com/CodeStrux/aether",
      homepage: "https://aether.codestrux.tech",
      main: "dist/index.js",
      types: "dist/index.d.ts",
      files: ["dist", "README.md", "LICENSE"],
      keywords: ["x402", "stellar", "facilitator", "bazaar", "payments", "mcp"],
    });
    expect(metadata).not.toHaveProperty("private");
    expect(metadata.dependencies).not.toHaveProperty("@codestrux/aether-facilitator");
    expect(metadata.devDependencies["@codestrux/aether-facilitator"]).toBe("file:../facilitator");
  });
});

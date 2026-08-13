import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("package shape", () => {
  it("is private-but-publishable without a facilitator runtime dependency", async () => {
    const metadata = JSON.parse(
      await readFile(resolve(packageDirectory, "package.json"), "utf8"),
    ) as any;

    expect(metadata).toMatchObject({
      name: "x402-stellar-seller-kit",
      private: true,
      main: "dist/index.js",
      types: "dist/index.d.ts",
      files: ["dist", "README.md"],
    });
    expect(metadata.dependencies).not.toHaveProperty("x402-stellar-facilitator");
    expect(metadata.devDependencies["x402-stellar-facilitator"]).toBe("file:../facilitator");
  });
});

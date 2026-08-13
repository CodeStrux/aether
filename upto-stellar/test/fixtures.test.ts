import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fixtureDocuments, serializeFixture } from "../src/fixtures.js";

const fixtureRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

describe("deterministic upto fixtures", () => {
  it("regenerates every committed vector byte-for-byte", async () => {
    const documents = await fixtureDocuments();
    expect(Object.keys(documents).sort()).toEqual([
      "expired.json",
      "over-max.json",
      "spender-mismatch.json",
      "valid-authorize-100-settle-37.json",
    ]);
    for (const [name, document] of Object.entries(documents)) {
      await expect(readFile(resolve(fixtureRoot, name), "utf8")).resolves.toBe(
        serializeFixture(document),
      );
    }
  });

  it("covers valid partial, over-max, expiry, and signed-spender mismatch outcomes", async () => {
    const documents = await fixtureDocuments();
    expect(documents["valid-authorize-100-settle-37.json"].expected).toEqual({
      verify: "valid",
      settle: "success",
      amount: "37",
    });
    expect(documents["over-max.json"].expected.settle).toBe(
      "invalid_upto_stellar_payload_settlement_exceeds_amount",
    );
    expect(documents["expired.json"].expected.verify).toBe(
      "invalid_upto_stellar_payload_authorization_deadline",
    );
    expect(documents["spender-mismatch.json"].expected.verify).toBe(
      "invalid_upto_stellar_payload_wrong_spender",
    );
  });
});

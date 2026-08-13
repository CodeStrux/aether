import { describe, expect, it } from "vitest";

import { expandSearchQuery } from "../src/bazaar/search-expansions.js";

describe("expandSearchQuery", () => {
  it.each([
    ["Will rain spoil a weekend hike?", ["weather", "forecast"]],
    ["what's 250 euros in yen?", ["fx", "currency"]],
    ["locate a street address", ["geocode", "maps"]],
    ["look up supporting documents", ["search", "query"]],
    ["explain this question from supplied evidence", ["llm", "answer"]],
    ["when does my train arrive?", ["transit", "arrivals"]],
    ["Ethereum token quote", ["crypto", "ticker"]],
    ["PM2.5 and ozone levels", ["air", "quality"]],
    ["breaking stories in robotics", ["news", "headlines"]],
    ["UTC offset for San Jose", ["timezone", "zone"]],
  ])("maps a held-out-style paraphrase to domain vocabulary: %s", (query, expected) => {
    const terms = new Set(expandSearchQuery(query).split(" OR "));
    for (const term of expected) expect(terms).toContain(term);
  });

  it("does not force an unrelated request into a fixture domain", () => {
    expect(expandSearchQuery("resize a product image")).toBe("");
  });
});

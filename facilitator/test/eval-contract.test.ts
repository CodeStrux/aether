import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

type Judgment = Readonly<{
  query: string;
  class: string;
  judgments: Record<string, 0 | 1 | 2 | 3>;
}>;

const fixtureUrl = new URL("../../eval/catalog-fixture.sql", import.meta.url);
const queriesUrl = new URL("../../eval/queries.jsonl", import.meta.url);
const baselineUrl = new URL("../../eval/baseline.json", import.meta.url);

async function loadJudgments(): Promise<Judgment[]> {
  const source = await readFile(queriesUrl, "utf8");
  return source.trim().split("\n").map((line) => JSON.parse(line) as Judgment);
}

describe("Bazaar evaluation corpus contract", () => {
  it("ships a broad, adversarial catalog and independently labeled intent set", async () => {
    const [fixture, queries, baselineSource] = await Promise.all([
      readFile(fixtureUrl, "utf8"),
      loadJudgments(),
      readFile(baselineUrl, "utf8"),
    ]);

    // The fixture is deliberately deterministic: 120 varied HTTP resources, 12 MCP tools,
    // and 20 hand-authored adversarial listings. Changing any cohort risks invalidating the
    // frozen corpus instead of merely changing a ranker's output.
    expect(fixture).toMatch(/generate_series\(1,\s*120\)/);
    expect(fixture).toMatch(/generate_series\(1,\s*12\)/);
    const distractorBlock = fixture.slice(fixture.indexOf("with distractors"));
    expect(distractorBlock.match(/^\s*\('/gm)).toHaveLength(20);
    expect(fixture).toContain("Weather Wize");
    expect(fixture).toContain("tag-stuffed");
    expect(fixture).toContain("2019-01-01T00:00:00Z");
    expect(fixture).toContain("https://shared.example/quote");
    expect(fixture).toContain("GSHAREDONE");
    expect(fixture).toContain("GSHAREDTWO");
    expect(fixture).toContain("GSHAREDTHREE");
    expect(fixture).toContain("GSHAREDFOUR");

    expect(queries).toHaveLength(60);
    expect(new Set(queries.map((entry) => entry.class))).toEqual(new Set([
      "exact-name",
      "capability",
      "task-phrasing",
      "parameter-centric",
      "misspelling",
      "mcp-tool",
    ]));
    expect(queries.every((entry) => entry.query.trim().length > 0)).toBe(true);
    expect(queries.every((entry) => Object.values(entry.judgments).some((grade) => grade > 0))).toBe(true);
    expect(queries.every((entry) => Object.values(entry.judgments).every((grade) =>
      Number.isInteger(grade) && grade >= 0 && grade <= 3,
    ))).toBe(true);

    const baseline = JSON.parse(baselineSource) as {
      metrics?: { ndcgAt10?: unknown; queries?: unknown };
      byClass?: Record<string, { ndcgAt10?: unknown }>;
      status?: unknown;
    };
    expect(baseline.status).toBeUndefined();
    expect(baseline.metrics?.ndcgAt10).toEqual(expect.any(Number));
    expect(baseline.metrics?.queries).toBe(60);
    expect(Number(baseline.byClass?.capability?.ndcgAt10)).toBeGreaterThanOrEqual(0.5);
    expect(Number(baseline.byClass?.["task-phrasing"]?.ndcgAt10)).toBeGreaterThanOrEqual(0.5);
  });
});

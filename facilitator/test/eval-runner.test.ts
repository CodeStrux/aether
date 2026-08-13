import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  appendMetricsHistory,
  DEFAULT_QUERIES_PATH,
  parseEvalArgs,
  resultFilename,
  type EvalReport,
} from "../../eval/runner.ts";

const metrics = {
  ndcgAt10: 0.8,
  mrrAt10: 0.75,
  recallAt50: 1,
  zeroResultRate: 0,
  queries: 2,
};

const report: EvalReport = {
  version: 1,
  gitSha: "abc123def456",
  generatedAt: "2026-08-12T12:00:00.000Z",
  metrics,
  byClass: { capability: metrics },
};

describe("eval CLI", () => {
  it("defaults to the frozen query set and lexical mode", () => {
    expect(parseEvalArgs([], "/workspace")).toEqual({
      check: false,
      rerank: false,
      queriesPath: DEFAULT_QUERIES_PATH,
      isDefault: true,
    });
  });

  it("resolves an alternate query set from the caller and keeps it out of baseline checks", () => {
    expect(parseEvalArgs(["--queries", "labels/held-out.jsonl", "--rerank"], "/workspace"))
      .toEqual({
        check: false,
        rerank: true,
        queriesPath: resolve("/workspace", "labels/held-out.jsonl"),
        isDefault: false,
      });
    expect(() => parseEvalArgs(["--queries", "held-out.jsonl", "--check"], "/workspace"))
      .toThrow("--check requires the default lexical query set");
  });

  it.each([
    [["--queries"], "--queries requires a path"],
    [["--wat"], "Unknown eval option"],
    [["--rerank", "--check"], "--check requires the default lexical query set"],
  ])("rejects invalid arguments", (argv, message) => {
    expect(() => parseEvalArgs(argv, "/workspace")).toThrow(message);
  });

  it("uses a path-safe query basename and a distinct rerank suffix", () => {
    expect(resultFilename("abc123def456", "/tmp/Held Out @ 2.jsonl", false))
      .toBe("abc123def456-held-out-2.json");
    expect(resultFilename("abc123def456", "/tmp/Held Out @ 2.jsonl", true))
      .toBe("abc123def456-held-out-2-rerank.json");
    expect(() => resultFilename("../escape", "/tmp/queries.jsonl", false)).toThrow();
  });

  it("deduplicates aggregate history without serializing query text", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "x402-eval-history-"));
    const path = resolve(directory, "metrics-history.json");

    await appendMetricsHistory(path, report, "queries", "lexical");
    await appendMetricsHistory(path, {
      ...report,
      generatedAt: "2026-08-12T13:00:00.000Z",
    }, "queries", "lexical");

    const source = await readFile(path, "utf8");
    const history = JSON.parse(source) as Array<Record<string, unknown>>;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      gitSha: report.gitSha,
      generatedAt: "2026-08-12T13:00:00.000Z",
      querySet: "queries",
      mode: "lexical",
      metrics,
    });
    expect(source).not.toContain("query\"");
    expect(source).not.toContain("judgments");
  });

  it("keeps two rerank gates as two rows rather than one overwriting the other", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "x402-eval-history-"));
    const path = resolve(directory, "metrics-history.json");

    await appendMetricsHistory(path, report, "queries", "openrouter:gate0");
    await appendMetricsHistory(path, report, "queries", "openrouter:gate4");

    const history = JSON.parse(await readFile(path, "utf8")) as Array<Record<string, unknown>>;
    expect(history.map((entry) => entry.mode)).toEqual(["openrouter:gate0", "openrouter:gate4"]);
  });
});

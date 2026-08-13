import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Judgment = Readonly<{
  query: string;
  class: string;
  judgments: Record<string, 0 | 1 | 2 | 3>;
}>;

export type MetricSet = Readonly<{
  ndcgAt10: number;
  mrrAt10: number;
  recallAt50: number;
  zeroResultRate: number;
  queries: number;
}>;

export type EvalReport = Readonly<{
  version: 1;
  gitSha: string;
  generatedAt: string;
  metrics: MetricSet;
  byClass: Record<string, MetricSet>;
}>;

export type EvalArgs = Readonly<{
  check: boolean;
  rerank: boolean;
  queriesPath: string;
  isDefault: boolean;
}>;

const directory = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_QUERIES_PATH = resolve(directory, "queries.jsonl");

export function parseEvalArgs(argv: readonly string[], cwd = process.cwd()): EvalArgs {
  let check = false;
  let rerank = false;
  let queriesPath = DEFAULT_QUERIES_PATH;
  let sawQueries = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--check") {
      if (check) throw new Error("Duplicate eval option: --check");
      check = true;
      continue;
    }
    if (argument === "--rerank") {
      if (rerank) throw new Error("Duplicate eval option: --rerank");
      rerank = true;
      continue;
    }
    if (argument === "--queries") {
      if (sawQueries) throw new Error("Duplicate eval option: --queries");
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("--queries requires a path");
      queriesPath = resolve(cwd, value);
      sawQueries = true;
      index += 1;
      continue;
    }
    throw new Error(`Unknown eval option: ${argument}`);
  }
  const isDefault = resolve(queriesPath) === DEFAULT_QUERIES_PATH;
  if (check && (!isDefault || rerank)) {
    throw new Error("--check requires the default lexical query set");
  }
  return Object.freeze({ check, rerank, queriesPath, isDefault });
}

export function querySetName(queriesPath: string): string {
  const filename = basename(queriesPath, extname(queriesPath));
  return filename
    .normalize("NFKD")
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64) || "queries";
}

export function resultFilename(gitSha: string, queriesPath: string, rerank: boolean): string {
  if (!/^(?:[0-9a-f]{4,64}|nogit)$/u.test(gitSha)) throw new Error("Invalid git SHA");
  return `${gitSha}-${querySetName(queriesPath)}${rerank ? "-rerank" : ""}.json`;
}

export async function loadJudgments(path: string): Promise<Judgment[]> {
  const source = await readFile(path, "utf8");
  const lines = source.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) throw new Error("Query label file is empty");
  return lines.map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`Invalid query label JSON on line ${index + 1}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid query label on line ${index + 1}`);
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.query !== "string" || record.query.trim() === "" || record.query.length > 512 ||
      typeof record.class !== "string" || record.class.trim() === "" || record.class.length > 100 ||
      !record.judgments || typeof record.judgments !== "object" || Array.isArray(record.judgments) ||
      !Object.values(record.judgments as Record<string, unknown>).every((grade) =>
        Number.isInteger(grade) && Number(grade) >= 0 && Number(grade) <= 3
      )
    ) throw new Error(`Invalid query label on line ${index + 1}`);
    return record as Judgment;
  });
}

export function assertBaseline(report: EvalReport, baseline: Partial<EvalReport> & { status?: string }): void {
  if (baseline.status === "pending-local-postgres") {
    throw new Error("eval/baseline.json is pending a PostgreSQL-backed run; run eval/run.ts without --check first");
  }
  const expected = baseline.metrics?.ndcgAt10;
  if (typeof expected !== "number" || expected <= 0) {
    throw new Error("eval/baseline.json has no valid nDCG@10 baseline");
  }
  if (report.metrics.ndcgAt10 < expected * 0.98) {
    throw new Error(
      `nDCG@10 regressed from ${expected.toFixed(4)} to ${report.metrics.ndcgAt10.toFixed(4)} (more than 2%)`,
    );
  }
  for (const [klass, previous] of Object.entries(baseline.byClass ?? {})) {
    const before = previous.ndcgAt10;
    const after = report.byClass[klass]?.ndcgAt10;
    if (typeof before !== "number" || typeof after !== "number" || after < before * 0.98) {
      throw new Error(`nDCG@10 for ${klass} regressed beyond the 2% tolerance`);
    }
  }
  for (const klass of ["capability", "task-phrasing"]) {
    if ((report.byClass[klass]?.ndcgAt10 ?? 0) < 0.5) {
      throw new Error(`nDCG@10 for ${klass} is below 0.5`);
    }
  }
}

/**
 * How a run was retrieved: `lexical`, or `openrouter:gate<N>` naming the query-length gate
 * that produced it. The gate belongs in the label for the same reason the query set does —
 * two thresholds over one corpus are two different numbers, not one row measured twice.
 */
export type EvalMode = "lexical" | `openrouter:gate${number}`;

export async function appendMetricsHistory(
  path: string,
  report: EvalReport,
  querySet: string,
  mode: EvalMode,
): Promise<void> {
  let existing: unknown = [];
  try {
    existing = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (!Array.isArray(existing)) throw new Error("Metrics history must be a JSON array");
  const entry = {
    gitSha: report.gitSha,
    generatedAt: report.generatedAt,
    querySet,
    mode,
    metrics: report.metrics,
    byClass: report.byClass,
  };
  const next = existing.filter((item) => {
    if (!item || typeof item !== "object") return true;
    const record = item as Record<string, unknown>;
    return record.gitSha !== entry.gitSha || record.querySet !== querySet || record.mode !== mode;
  });
  next.push(entry);
  const bounded = next.slice(-100);
  await mkdir(dirname(path), { recursive: true });
  const temporary = resolve(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(bounded, null, 2) + "\n", { flag: "wx" });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

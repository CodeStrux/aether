import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

type Judgment = Readonly<{ query: string; class: string; judgments: Record<string, 0 | 1 | 2 | 3> }>;
type MetricSet = Readonly<{ ndcgAt10: number; mrrAt10: number; recallAt50: number; zeroResultRate: number; queries: number }>;
type Report = Readonly<{ version: 1; gitSha: string; generatedAt: string; metrics: MetricSet; byClass: Record<string, MetricSet> }>;

const directory = dirname(fileURLToPath(import.meta.url));
const requireFromFacilitator = createRequire(new URL("../facilitator/package.json", import.meta.url));
const { Pool } = requireFromFacilitator("pg") as typeof import("pg");

function databaseUrls(): { control: string; evaluation: string } {
  const source = process.env.DATABASE_URL ?? "postgres://x402f:x402f-local@127.0.0.1:5434/x402f";
  const control = new URL(source);
  const evaluation = new URL(source);
  evaluation.pathname = "/x402f_eval";
  if (control.pathname === "/x402f_eval") control.pathname = "/postgres";
  return { control: control.href, evaluation: evaluation.href };
}

function resourceKey(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const listing = item as Record<string, unknown>;
  const resource = typeof listing.resource === "string"
    ? listing.resource
    : listing.resource && typeof listing.resource === "object"
      ? (listing.resource as Record<string, unknown>).url
      : listing.url;
  const accepts = Array.isArray(listing.accepts) ? listing.accepts[0] : undefined;
  const acceptance = accepts && typeof accepts === "object" ? accepts as Record<string, unknown> : {};
  const network = listing.network ?? acceptance.network;
  const payTo = listing.payTo ?? acceptance.payTo;
  const bazaar = listing.extensions && typeof listing.extensions === "object"
    ? (listing.extensions as Record<string, unknown>).bazaar
    : undefined;
  const info = bazaar && typeof bazaar === "object" ? (bazaar as Record<string, unknown>).info : undefined;
  const input = info && typeof info === "object" ? (info as Record<string, unknown>).input : undefined;
  const toolName = input && typeof input === "object" ? (input as Record<string, unknown>).toolName : undefined;
  return typeof network === "string" && typeof resource === "string" && typeof payTo === "string"
    ? [network, resource, typeof toolName === "string" ? toolName : "", payTo].join("|")
    : undefined;
}

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function evaluateQuery(returned: string[], judgments: Judgment["judgments"]): Omit<MetricSet, "queries"> {
  const gains = returned.slice(0, 10).map((key, index) => ((2 ** (judgments[key] ?? 0)) - 1) / Math.log2(index + 2));
  const ideal = Object.values(judgments).sort((left, right) => right - left).slice(0, 10)
    .map((grade, index) => ((2 ** grade) - 1) / Math.log2(index + 2));
  const relevant = Object.entries(judgments).filter(([, grade]) => grade > 0).map(([key]) => key);
  const first = returned.slice(0, 10).findIndex((key) => (judgments[key] ?? 0) > 0);
  const retrievedRelevant = returned.slice(0, 50).filter((key) => (judgments[key] ?? 0) > 0);
  return {
    ndcgAt10: ideal.length === 0 ? 0 : gains.reduce((sum, value) => sum + value, 0) / ideal.reduce((sum, value) => sum + value, 0),
    mrrAt10: first < 0 ? 0 : 1 / (first + 1),
    recallAt50: relevant.length === 0 ? 0 : retrievedRelevant.length / relevant.length,
    zeroResultRate: returned.length === 0 ? 1 : 0,
  };
}

function summarize(rows: Array<Omit<MetricSet, "queries">>): MetricSet {
  return {
    ndcgAt10: average(rows.map((row) => row.ndcgAt10)),
    mrrAt10: average(rows.map((row) => row.mrrAt10)),
    recallAt50: average(rows.map((row) => row.recallAt50)),
    zeroResultRate: average(rows.map((row) => row.zeroResultRate)),
    queries: rows.length,
  };
}

function printReport(report: Report): void {
  const rows = [["overall", report.metrics], ...Object.entries(report.byClass)];
  console.table(rows.map(([label, metrics]) => ({
    class: label,
    queries: metrics.queries,
    "nDCG@10": metrics.ndcgAt10.toFixed(4),
    "MRR@10": metrics.mrrAt10.toFixed(4),
    "Recall@50": metrics.recallAt50.toFixed(4),
    "zero-result": metrics.zeroResultRate.toFixed(4),
  })));
}

async function loadJudgments(): Promise<Judgment[]> {
  return (await readFile(resolve(directory, "queries.jsonl"), "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line) as Judgment);
}

async function rebuildDatabase(): Promise<InstanceType<typeof Pool>> {
  const { control, evaluation } = databaseUrls();
  const controlPool = new Pool({ connectionString: control });
  try {
    await controlPool.query('drop database if exists "x402f_eval" with (force)');
    await controlPool.query('create database "x402f_eval"');
  } finally {
    await controlPool.end();
  }
  const pool = new Pool({ connectionString: evaluation });
  const { runMigrations } = await import("../facilitator/dist/db/migrate.js");
  await runMigrations(pool, resolve(directory, "../facilitator/migrations"));
  await pool.query(await readFile(resolve(directory, "catalog-fixture.sql"), "utf8"));
  return pool;
}

async function searchWithRealHandler(pool: InstanceType<typeof Pool>, query: string): Promise<string[]> {
  const [{ createApp }, { createBazaarCatalog }] = await Promise.all([
    import("../facilitator/dist/app.js"),
    import("../facilitator/dist/bazaar/index.js"),
  ]);
  const catalog = createBazaarCatalog(pool, { searchArrayKey: "both" });
  const app = createApp({ catalog });
  const response = await app.request("/discovery/search?" + new URLSearchParams({ query, limit: "50" }));
  if (!response.ok) throw new Error("Search route returned " + response.status + " for " + JSON.stringify(query));
  const body = await response.json() as Record<string, unknown>;
  const listings = Array.isArray(body.resources) ? body.resources : Array.isArray(body.items) ? body.items : [];
  return listings.map(resourceKey).filter((key): key is string => key !== undefined);
}

async function fixtureKeysWithRealHandler(pool: InstanceType<typeof Pool>): Promise<Set<string>> {
  const [{ createApp }, { createBazaarCatalog }] = await Promise.all([
    import("../facilitator/dist/app.js"),
    import("../facilitator/dist/bazaar/index.js"),
  ]);
  const app = createApp({ catalog: createBazaarCatalog(pool, { searchArrayKey: "both" }) });
  const keys = new Set<string>();
  let offset = 0;
  for (;;) {
    const response = await app.request(
      "/discovery/resources?" + new URLSearchParams({ limit: "100", offset: String(offset) }),
    );
    if (!response.ok) throw new Error("List route returned " + response.status);
    const body = await response.json() as Record<string, unknown>;
    const listings = Array.isArray(body.items) ? body.items : [];
    for (const listing of listings) {
      const key = resourceKey(listing);
      if (key !== undefined) keys.add(key);
    }
    const pagination = body.pagination && typeof body.pagination === "object"
      ? body.pagination as Record<string, unknown>
      : {};
    const total = typeof pagination.total === "number" ? pagination.total : keys.size;
    offset += listings.length;
    if (listings.length === 0 || offset >= total) return keys;
  }
}

function assertJudgmentsReferenceFixture(judgments: Judgment[], fixtureKeys: ReadonlySet<string>): void {
  const missing = new Set<string>();
  for (const judgment of judgments) {
    for (const key of Object.keys(judgment.judgments)) {
      if (!fixtureKeys.has(key)) missing.add(key);
    }
  }
  if (missing.size > 0) {
    throw new Error(
      "Evaluation judgments reference resources absent from the fixture: " +
      [...missing].sort().join(", "),
    );
  }
}

function gitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: resolve(directory, ".."),
      encoding: "utf8",
    }).trim();
  } catch {
    return "nogit";
  }
}

async function checkBaseline(report: Report): Promise<void> {
  const baseline = JSON.parse(await readFile(resolve(directory, "baseline.json"), "utf8")) as Partial<Report> & { status?: string };
  if (baseline.status === "pending-local-postgres") {
    throw new Error("eval/baseline.json is pending a PostgreSQL-backed run; run eval/run.ts without --check first");
  }
  const expected = baseline.metrics?.ndcgAt10;
  if (typeof expected !== "number" || expected <= 0) throw new Error("eval/baseline.json has no valid nDCG@10 baseline");
  if (report.metrics.ndcgAt10 < expected * 0.98) {
    throw new Error("nDCG@10 regressed from " + expected.toFixed(4) + " to " + report.metrics.ndcgAt10.toFixed(4) + " (more than 2%)");
  }
}

async function main(): Promise<void> {
  const check = process.argv.slice(2).includes("--check");
  const judgments = await loadJudgments();
  const pool = await rebuildDatabase();
  try {
    assertJudgmentsReferenceFixture(judgments, await fixtureKeysWithRealHandler(pool));
    const rows: Array<{ class: string; metric: Omit<MetricSet, "queries"> }> = [];
    for (const judgment of judgments) {
      rows.push({ class: judgment.class, metric: evaluateQuery(await searchWithRealHandler(pool, judgment.query), judgment.judgments) });
    }
    const byClass = Object.fromEntries([...new Set(rows.map((row) => row.class))].sort().map((klass) => [
      klass, summarize(rows.filter((row) => row.class === klass).map((row) => row.metric)),
    ]));
    const report: Report = {
      version: 1, gitSha: gitSha(), generatedAt: new Date().toISOString(),
      metrics: summarize(rows.map((row) => row.metric)), byClass,
    };
    await mkdir(resolve(directory, "results"), { recursive: true });
    await writeFile(resolve(directory, "results", report.gitSha + ".json"), JSON.stringify(report, null, 2) + "\n");
    printReport(report);
    if (check) await checkBaseline(report);
  } finally {
    await pool.end();
  }
}

await main();

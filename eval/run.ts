import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  appendMetricsHistory,
  assertBaseline,
  loadJudgments,
  parseEvalArgs,
  querySetName,
  resultFilename,
  type EvalMode,
  type EvalReport,
  type Judgment,
  type MetricSet,
} from "./runner.ts";

const directory = dirname(fileURLToPath(import.meta.url));
const requireFromFacilitator = createRequire(new URL("../facilitator/package.json", import.meta.url));
const { Pool } = requireFromFacilitator("pg") as typeof import("pg");

type EvalPool = InstanceType<typeof Pool>;
type Candidate = Readonly<{ id: string; score: number }>;
type Ranker = Readonly<{
  name: string;
  rank(candidates: readonly Candidate[], query: string): Promise<readonly Candidate[]>;
}>;

function databaseUrls(): { control: string; evaluation: string } {
  const source = process.env.DATABASE_URL ?? "postgres://aether:aether-local@127.0.0.1:5434/aether";
  const control = new URL(source);
  const evaluation = new URL(source);
  evaluation.pathname = "/aether_eval";
  if (control.pathname === "/aether_eval") control.pathname = "/postgres";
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
  const gains = returned.slice(0, 10).map((key, index) =>
    ((2 ** (judgments[key] ?? 0)) - 1) / Math.log2(index + 2)
  );
  const ideal = Object.values(judgments).sort((left, right) => right - left).slice(0, 10)
    .map((grade, index) => ((2 ** grade) - 1) / Math.log2(index + 2));
  const relevant = Object.entries(judgments).filter(([, grade]) => grade > 0).map(([key]) => key);
  const first = returned.slice(0, 10).findIndex((key) => (judgments[key] ?? 0) > 0);
  const retrievedRelevant = returned.slice(0, 50).filter((key) => (judgments[key] ?? 0) > 0);
  return {
    ndcgAt10: ideal.length === 0
      ? 0
      : gains.reduce((sum, value) => sum + value, 0) / ideal.reduce((sum, value) => sum + value, 0),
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

function printReport(report: EvalReport): void {
  const rows: Array<[string, MetricSet]> = [["overall", report.metrics], ...Object.entries(report.byClass)];
  console.table(rows.map(([label, metrics]) => ({
    class: label,
    queries: metrics.queries,
    "nDCG@10": metrics.ndcgAt10.toFixed(4),
    "MRR@10": metrics.mrrAt10.toFixed(4),
    "Recall@50": metrics.recallAt50.toFixed(4),
    "zero-result": metrics.zeroResultRate.toFixed(4),
  })));
}

async function rebuildDatabase(): Promise<EvalPool> {
  const { control, evaluation } = databaseUrls();
  const controlPool = new Pool({ connectionString: control });
  try {
    await controlPool.query('drop database if exists "aether_eval" with (force)');
    await controlPool.query('create database "aether_eval"');
  } finally {
    await controlPool.end();
  }
  const pool = new Pool({ connectionString: evaluation });
  const { runMigrations } = await import("../facilitator/dist/db/migrate.js");
  await runMigrations(pool, resolve(directory, "../facilitator/migrations"));
  await pool.query(await readFile(resolve(directory, "catalog-fixture.sql"), "utf8"));
  return pool;
}

async function searchWithRealHandler(
  pool: EvalPool,
  query: string,
  ranker?: Ranker,
): Promise<string[]> {
  const [{ createApp }, { createBazaarCatalog }] = await Promise.all([
    import("../facilitator/dist/app.js"),
    import("../facilitator/dist/bazaar/index.js"),
  ]);
  const catalog = createBazaarCatalog(pool as never, {
    searchArrayKey: "both",
    ranker: ranker as never,
  });
  const app = createApp({ catalog });
  const response = await app.request("/discovery/search?" + new URLSearchParams({ query, limit: "50" }));
  if (!response.ok) throw new Error(`Search route returned ${response.status} for ${JSON.stringify(query)}`);
  const body = await response.json() as Record<string, unknown>;
  const listings = Array.isArray(body.resources) ? body.resources : Array.isArray(body.items) ? body.items : [];
  return listings.map(resourceKey).filter((key): key is string => key !== undefined);
}

async function fixtureKeysWithRealHandler(pool: EvalPool): Promise<Set<string>> {
  const [{ createApp }, { createBazaarCatalog }] = await Promise.all([
    import("../facilitator/dist/app.js"),
    import("../facilitator/dist/bazaar/index.js"),
  ]);
  const app = createApp({ catalog: createBazaarCatalog(pool as never, { searchArrayKey: "both" }) });
  const keys = new Set<string>();
  let offset = 0;
  for (;;) {
    const response = await app.request(
      "/discovery/resources?" + new URLSearchParams({ limit: "100", offset: String(offset) }),
    );
    if (!response.ok) throw new Error(`List route returned ${response.status}`);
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
      "Evaluation judgments reference resources absent from the fixture: " + [...missing].sort().join(", "),
    );
  }
}

function gitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: resolve(directory, ".."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "nogit";
  }
}

async function prepareReranker(pool: EvalPool): Promise<Readonly<{
  ranker: Ranker;
  mode: EvalMode;
  assertComplete(): void;
}>> {
  const [{ parseSearchRerankConfig }, embeddings, { createBazaarStore }] = await Promise.all([
    import("../facilitator/dist/config.js"),
    import("../facilitator/dist/bazaar/embeddings.js"),
    import("../facilitator/dist/bazaar/store.js"),
  ]);
  const config = parseSearchRerankConfig(process.env);
  if (config.provider !== "openrouter") {
    throw new Error("--rerank requires SEARCH_RERANK=openrouter and its OpenRouter settings");
  }
  const provider = new embeddings.OpenRouterEmbeddingClient({
    apiKey: config.apiKey,
    model: config.model,
  });
  const indexer = embeddings.createEmbeddingIndexer(
    pool as never,
    provider,
    config.model,
    {
      documentTimeoutMs: config.timeoutMs,
      backfillTimeoutMs: config.backfillTimeoutMs,
    },
  );
  const store = createBazaarStore(pool as never);
  const listings = [];
  for (let offset = 0;;) {
    const page = await store.list({ limit: 100, offset });
    listings.push(...page.items);
    offset += page.items.length;
    if (page.items.length === 0 || offset >= page.total) break;
  }
  await indexer.indexMany(listings);

  const base = embeddings.createEmbeddingRanker(
    pool as never,
    provider,
    config.model,
    { timeoutMs: config.timeoutMs, minQueryWords: config.minQueryWords },
  );
  const { contentWords } = await import("../facilitator/dist/bazaar/search.js");
  console.log(
    `rerank: model=${config.model} minQueryWords=${config.minQueryWords} ` +
      `timeoutMs=${config.timeoutMs} backfillTimeoutMs=${config.backfillTimeoutMs}`,
  );
  let attempted = 0;
  let completed = 0;
  let gated = 0;
  const ranker: Ranker = {
    name: base.name,
    async rank(candidates, query) {
      attempted += 1;
      if (config.minQueryWords > 0 && contentWords(query).length < config.minQueryWords) gated += 1;
      const ranked = await base.rank(candidates as never, query);
      completed += 1;
      return ranked;
    },
  };
  return {
    ranker,
    mode: `openrouter:gate${config.minQueryWords}`,
    assertComplete() {
      if (attempted === 0 || completed !== attempted) {
        throw new Error("Rerank evaluation was incomplete; no rerank metrics were written");
      }
      console.log(`rerank: ${attempted - gated}/${attempted} queries reranked, ${gated} left lexical`);
    },
  };
}

async function main(): Promise<void> {
  const args = parseEvalArgs(process.argv.slice(2));
  const judgments = await loadJudgments(args.queriesPath);
  const pool = await rebuildDatabase();
  try {
    assertJudgmentsReferenceFixture(judgments, await fixtureKeysWithRealHandler(pool));
    const reranking = args.rerank ? await prepareReranker(pool) : undefined;
    const rows: Array<{ class: string; metric: Omit<MetricSet, "queries"> }> = [];
    for (const judgment of judgments) {
      rows.push({
        class: judgment.class,
        metric: evaluateQuery(
          await searchWithRealHandler(pool, judgment.query, reranking?.ranker),
          judgment.judgments,
        ),
      });
    }
    reranking?.assertComplete();
    const byClass = Object.fromEntries([...new Set(rows.map((row) => row.class))].sort().map((klass) => [
      klass,
      summarize(rows.filter((row) => row.class === klass).map((row) => row.metric)),
    ]));
    const report: EvalReport = {
      version: 1,
      gitSha: gitSha(),
      generatedAt: new Date().toISOString(),
      metrics: summarize(rows.map((row) => row.metric)),
      byClass,
    };
    await mkdir(resolve(directory, "results"), { recursive: true });
    await writeFile(
      resolve(directory, "results", resultFilename(report.gitSha, args.queriesPath, args.rerank)),
      JSON.stringify(report, null, 2) + "\n",
    );
    await appendMetricsHistory(
      resolve(directory, "../ui/metrics-history.json"),
      report,
      querySetName(args.queriesPath),
      reranking?.mode ?? "lexical",
    );
    printReport(report);
    if (args.check) {
      const baseline = JSON.parse(await readFile(resolve(directory, "baseline.json"), "utf8"));
      assertBaseline(report, baseline);
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}

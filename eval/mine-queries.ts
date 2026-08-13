import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { QueryResult, QueryResultRow } from "pg";

import type { Judgment } from "./runner.ts";

interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

type CandidateClass = "mined-zero-result" | "mined-low-rank-click";

export async function mineQueryCandidates(
  db: Queryable,
  limit = 50,
): Promise<Array<Judgment & { class: CandidateClass }>> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError("Invalid mining limit");
  const result = await db.query<{
    query: string;
    class: CandidateClass;
  } & QueryResultRow>(
    `with aggregated as (
       select
         query,
         count(*) filter (where cardinality(result_ids) = 0) as zero_count,
         count(*) filter (
           where chosen_resource_id is not null
             and array_position(result_ids, chosen_resource_id) > $1
         ) as low_rank_count,
         max(at) as last_seen
       from search_log
       group by query
     ), categorized as (
       select query, 'mined-zero-result'::text as class,
         zero_count as frequency, last_seen, 0 as priority
       from aggregated where zero_count > 0
       union all
       select query, 'mined-low-rank-click'::text as class,
         low_rank_count as frequency, last_seen, 1 as priority
       from aggregated where low_rank_count > 0
     ), deduplicated as (
       select distinct on (query) query, class, frequency, last_seen
       from categorized
       order by query, priority, frequency desc
     )
     select query, class
     from deduplicated
     order by frequency desc, last_seen desc, query
     limit $2`,
    [3, limit],
  );
  return result.rows.map((row) => ({ query: row.query, class: row.class, judgments: {} }));
}

export function toJsonLines(candidates: readonly Judgment[]): string {
  return candidates.map((candidate) => JSON.stringify(candidate)).join("\n") + (candidates.length ? "\n" : "");
}

function parseLimit(argv: readonly string[]): number {
  if (argv.length === 0) return 50;
  if (argv.length !== 2 || argv[0] !== "--limit") throw new Error("Usage: mine-queries.ts [--limit 1..500]");
  const limit = Number(argv[1]);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Usage: mine-queries.ts [--limit 1..500]");
  return limit;
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("configuration");
  const requireFromFacilitator = createRequire(new URL("../facilitator/package.json", import.meta.url));
  const { Pool } = requireFromFacilitator("pg") as typeof import("pg");
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    process.stdout.write(toJsonLines(await mineQueryCandidates(pool, parseLimit(process.argv.slice(2)))));
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stderr.write("mine-queries: failed\n");
    process.exitCode = 1;
  });
}

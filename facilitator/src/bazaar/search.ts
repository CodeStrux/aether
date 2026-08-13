import { createHash } from "node:crypto";

import type { QueryResultRow } from "pg";

import { expandSearchQuery } from "./search-expansions.js";
import {
  buildListWhere,
  RESOURCE_SELECT_COLUMNS,
  type ListFilters,
  type ListingRow,
  type Queryable,
} from "./store.js";

export const RANK_WEIGHTS = Object.freeze({
  lexical: 0.55,
  trgm: 0.20,
  recency: 0.15,
  popularity: 0.10,
});

const OR_FALLBACK_PENALTY = 0.90;
const EXPANSION_PENALTY = 0.80;
const MAX_CONTENT_WORDS = 32;
const MAX_CONTENT_WORD_LENGTH = 64;
const CONTENT_WORD = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu;
const STOP_WORDS = new Set([
  "a", "about", "an", "and", "are", "as", "at", "be", "by", "can", "could",
  "for", "from", "i", "in", "into", "is", "it", "me", "my", "need", "of", "on",
  "or", "please", "that", "the", "this", "to", "want", "with", "would",
]);

/** The bounded, de-duplicated, stop-word-free words a query actually searches on. */
export function contentWords(query: string): string[] {
  const words: string[] = [];
  const seen = new Set<string>();
  for (const match of query.matchAll(CONTENT_WORD)) {
    const word = match[0].slice(0, MAX_CONTENT_WORD_LENGTH);
    const key = word.toLocaleLowerCase("en-US");
    if (STOP_WORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    words.push(word);
    if (words.length === MAX_CONTENT_WORDS) break;
  }
  return words;
}

/** Build a bounded websearch OR expression without carrying query operators into SQL. */
export function contentWordOrQuery(query: string): string {
  return contentWords(query).join(" OR ");
}

export type SearchCandidate = ListingRow & Readonly<{ score: number }>;

export interface Ranker {
  readonly name: string;
  rank(candidates: readonly SearchCandidate[], query: string): Promise<readonly SearchCandidate[]>;
}

export const LEXICAL_RANKER: Ranker = Object.freeze({
  name: "lexical-identity",
  async rank(candidates: readonly SearchCandidate[]) {
    return candidates;
  },
});

export type SearchRequest = Readonly<{
  query: string;
  type?: "http" | "mcp";
  payTo?: string;
  scheme?: string;
  network?: string;
  extensions?: string;
  limit: number;
  cursor?: string;
}>;

export type SearchResult = Readonly<{
  items: SearchCandidate[];
  partialResults: boolean;
  cursor: string | null;
}>;

type Cursor = Readonly<{ qh: string; offset: number }>;

export class InvalidDiscoveryCursorError extends Error {
  constructor() {
    super("Invalid discovery cursor");
    this.name = "InvalidDiscoveryCursorError";
  }
}

function queryHash(request: SearchRequest): string {
  const filters = {
    query: request.query,
    type: request.type ?? null,
    payTo: request.payTo ?? null,
    scheme: request.scheme ?? null,
    network: request.network ?? null,
    extensions: request.extensions ?? null,
  };
  return createHash("sha256").update(JSON.stringify(filters)).digest("hex");
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string): Cursor {
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      decoded === null ||
      typeof decoded !== "object" ||
      Array.isArray(decoded) ||
      typeof (decoded as Record<string, unknown>).qh !== "string" ||
      !Number.isSafeInteger((decoded as Record<string, unknown>).offset) ||
      Number((decoded as Record<string, unknown>).offset) < 0
    ) throw new InvalidDiscoveryCursorError();
    return decoded as Cursor;
  } catch (error) {
    if (error instanceof InvalidDiscoveryCursorError) throw error;
    throw new InvalidDiscoveryCursorError();
  }
}

/** PostgreSQL-only lexical retrieval with a pluggable post-retrieval ranking seam. */
export async function searchResources(
  db: Queryable,
  request: SearchRequest,
  ranker: Ranker = LEXICAL_RANKER,
): Promise<SearchResult> {
  const qh = queryHash(request);
  const decoded = request.cursor === undefined ? undefined : decodeCursor(request.cursor);
  const offset = decoded?.qh === qh ? decoded.offset : 0;
  const where = buildListWhere({
    type: request.type,
    payTo: request.payTo,
    scheme: request.scheme,
    network: request.network,
    extensions: request.extensions,
  } as Omit<ListFilters, "limit" | "offset">, 4);
  const values = [
    request.query,
    contentWordOrQuery(request.query),
    expandSearchQuery(request.query),
    ...where.values,
    request.limit + 1,
    offset,
  ];
  const limitIndex = where.nextIndex;
  const offsetIndex = where.nextIndex + 1;
  const lexical = RANK_WEIGHTS.lexical.toFixed(2);
  const trgm = RANK_WEIGHTS.trgm.toFixed(2);
  const recency = RANK_WEIGHTS.recency.toFixed(2);
  const popularity = RANK_WEIGHTS.popularity.toFixed(2);

  const result = await db.query<SearchCandidate & QueryResultRow>(
    `with query_params as (
       select
         websearch_to_tsquery('english', $1) as direct_query,
         websearch_to_tsquery('english', $2) as fallback_query,
         websearch_to_tsquery('english', $3) as expansion_query
     ),
     direct_candidates as (
       select ${RESOURCE_SELECT_COLUMNS},
         ${lexical} * ts_rank_cd(search_tsv, direct_query) +
         ${trgm} * greatest(
           similarity(coalesce(service_name, ''), $1),
           similarity(coalesce(tool_name, ''), $1)
         ) +
         ${recency} * power(0.5, extract(epoch from (now() - last_seen_at)) / 86400.0 / 14.0) +
         ${popularity} * ln(1 + times_seen) as score
       from resources
       cross join query_params
       where ${where.clause}
         and (
           search_tsv @@ direct_query
           or similarity(service_name, $1) > 0.3
           or similarity(coalesce(tool_name, ''), $1) > 0.3
         )
     ),
     fallback_candidates as (
       select ${RESOURCE_SELECT_COLUMNS},
         ${OR_FALLBACK_PENALTY.toFixed(2)} * (
           ${lexical} * ts_rank_cd(search_tsv, fallback_query) +
           ${trgm} * greatest(
             similarity(coalesce(service_name, ''), $1),
             similarity(coalesce(tool_name, ''), $1)
           ) +
           ${recency} * power(0.5, extract(epoch from (now() - last_seen_at)) / 86400.0 / 14.0) +
           ${popularity} * ln(1 + times_seen)
         ) as score
       from resources
       cross join query_params
       where ${where.clause}
         and not exists (select 1 from direct_candidates)
         and search_tsv @@ fallback_query
     ),
     expansion_candidates as (
       select ${RESOURCE_SELECT_COLUMNS},
         ${EXPANSION_PENALTY.toFixed(2)} * (
           ${lexical} * ts_rank_cd(search_tsv, expansion_query) +
           ${trgm} * greatest(
             similarity(coalesce(service_name, ''), $3),
             similarity(coalesce(tool_name, ''), $3)
           ) +
           ${recency} * power(0.5, extract(epoch from (now() - last_seen_at)) / 86400.0 / 14.0) +
           ${popularity} * ln(1 + times_seen)
         ) as score
       from resources
       cross join query_params
       where ${where.clause}
         and not exists (select 1 from direct_candidates)
         and numnode(expansion_query) > 0
         and search_tsv @@ expansion_query
     ),
     all_candidates as (
       select * from direct_candidates
       union all
       select * from fallback_candidates
       union all
       select * from expansion_candidates
     ),
     ranked as (
       select distinct on (id) *
       from all_candidates
       order by id, score desc nulls last
     )
     select * from ranked
     order by score desc nulls last, id
     limit $${limitIndex} offset $${offsetIndex}`,
    values,
  );

  const truncated = result.rows.length > request.limit;
  const candidates = result.rows.slice(0, request.limit);
  let ranked: readonly SearchCandidate[] = candidates;
  let degraded = false;
  try {
    ranked = await ranker.rank(candidates, request.query);
  } catch {
    degraded = true;
  }
  const items = [...ranked];
  const partialResults = truncated || degraded;
  const cursor = truncated ? encodeCursor({ qh, offset: offset + items.length }) : null;

  try {
    await db.query(
      `insert into search_log (query, network, result_ids, top_score, partial)
       values ($1, $2, $3::uuid[], $4, $5)`,
      [request.query, request.network ?? null, items.map((item) => item.id), items[0]?.score ?? null, partialResults],
    );
  } catch {
    // Search logging is observability, not part of the discovery response.
    // Never turn a successfully ranked page into a 503 because its audit row
    // could not be persisted; report the degradation honestly instead.
    return { items, partialResults: true, cursor };
  }
  return { items, partialResults, cursor };
}

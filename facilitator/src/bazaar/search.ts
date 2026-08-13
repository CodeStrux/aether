import { createHash } from "node:crypto";

import type { QueryResultRow } from "pg";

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
  } as Omit<ListFilters, "limit" | "offset">, 2);
  const values = [request.query, ...where.values, request.limit + 1, offset];
  const limitIndex = where.nextIndex;
  const offsetIndex = where.nextIndex + 1;
  const lexical = RANK_WEIGHTS.lexical.toFixed(2);
  const trgm = RANK_WEIGHTS.trgm.toFixed(2);
  const recency = RANK_WEIGHTS.recency.toFixed(2);
  const popularity = RANK_WEIGHTS.popularity.toFixed(2);

  const result = await db.query<SearchCandidate & QueryResultRow>(
    `with ranked as (
       select ${RESOURCE_SELECT_COLUMNS},
         ${lexical} * ts_rank_cd(search_tsv, websearch_to_tsquery('english', $1)) +
         ${trgm} * greatest(
           similarity(coalesce(service_name, ''), $1),
           similarity(coalesce(tool_name, ''), $1)
         ) +
         ${recency} * power(0.5, extract(epoch from (now() - last_seen_at)) / 86400.0 / 14.0) +
         ${popularity} * ln(1 + times_seen) as score
       from resources
       where ${where.clause}
         and (
           search_tsv @@ websearch_to_tsquery('english', $1)
           or similarity(service_name, $1) > 0.3
           or similarity(coalesce(tool_name, ''), $1) > 0.3
         )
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

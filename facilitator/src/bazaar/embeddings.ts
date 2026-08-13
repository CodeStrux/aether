import { createHash } from "node:crypto";

import type { QueryResultRow } from "pg";

import { contentWords, type Ranker, type SearchCandidate } from "./search.js";
import type { ListingRow, Queryable } from "./store.js";

const OPENROUTER_EMBEDDINGS_URL = "https://openrouter.ai/api/v1/embeddings";
const MAX_DOCUMENT_CHARS = 12_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_VECTOR_DIMENSIONS = 8_192;
const RERANK_WINDOW = 50;
const EMBEDDING_BATCH_SIZE = 32;

export interface EmbeddingProvider {
  embed(input: readonly string[], signal: AbortSignal): Promise<readonly (readonly number[])[]>;
}

export class SearchRerankTimeoutError extends Error {
  constructor() {
    super("Search embedding rerank timed out");
    this.name = "SearchRerankTimeoutError";
  }
}

function cleanPart(label: string, value: string | null | undefined): string | undefined {
  const cleaned = value?.replace(/\s+/gu, " ").trim();
  return cleaned ? `${label}: ${cleaned}` : undefined;
}

/** Build the public, bounded text whose hash versions a listing embedding. */
export function embeddingDocument(listing: ListingRow): string {
  return [
    cleanPart("service", listing.serviceName),
    cleanPart("tool", listing.toolName),
    cleanPart("description", listing.description),
    cleanPart("tags", listing.tags.join(" ")),
    cleanPart("parameters", listing.paramText),
    cleanPart("type", listing.type),
  ].filter((part): part is string => part !== undefined).join("\n").slice(0, MAX_DOCUMENT_CHARS);
}

export function embeddingContentHash(listing: ListingRow): string {
  return createHash("sha256").update(embeddingDocument(listing)).digest("hex");
}

function validVector(value: unknown): value is number[] {
  return Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_VECTOR_DIMENSIONS &&
    value.every((item) => typeof item === "number" && Number.isFinite(item));
}

function assertVector(value: unknown): number[] {
  if (!validVector(value)) throw new Error("OpenRouter returned an invalid embedding response");
  return value;
}

async function readBoundedResponse(response: Response): Promise<Uint8Array> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null && /^\d+$/u.test(declaredLength) &&
    Number(declaredLength) > MAX_RESPONSE_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("OpenRouter returned an invalid embedding response");
  }
  if (!response.body) throw new Error("OpenRouter returned an invalid embedding response");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("OpenRouter returned an invalid embedding response");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export class OpenRouterEmbeddingClient implements EmbeddingProvider {
  readonly #apiKey: string;
  readonly #model: string;
  readonly #fetch: typeof fetch;

  constructor(options: Readonly<{ apiKey: string; model: string; fetch?: typeof fetch }>) {
    this.#apiKey = options.apiKey;
    this.#model = options.model;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async embed(input: readonly string[], signal: AbortSignal): Promise<readonly number[][]> {
    if (input.length === 0 || input.length > 256 || input.some((item) => item.length > MAX_DOCUMENT_CHARS)) {
      throw new TypeError("Invalid embedding input");
    }
    const response = await this.#fetch(OPENROUTER_EMBEDDINGS_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${this.#apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: this.#model, input }),
      signal,
    });
    if (!response.ok) throw new Error(`OpenRouter embeddings request failed (${response.status})`);
    const bytes = await readBoundedResponse(response);
    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error("OpenRouter returned an invalid embedding response");
    }
    const data = decoded && typeof decoded === "object"
      ? (decoded as Record<string, unknown>).data
      : undefined;
    if (!Array.isArray(data) || data.length !== input.length) {
      throw new Error("OpenRouter returned an invalid embedding response");
    }
    const ordered: number[][] = new Array(input.length);
    for (const item of data) {
      if (!item || typeof item !== "object") throw new Error("OpenRouter returned an invalid embedding response");
      const record = item as Record<string, unknown>;
      if (!Number.isInteger(record.index) || Number(record.index) < 0 || Number(record.index) >= input.length) {
        throw new Error("OpenRouter returned an invalid embedding response");
      }
      const index = Number(record.index);
      if (ordered[index] !== undefined) throw new Error("OpenRouter returned an invalid embedding response");
      ordered[index] = assertVector(record.embedding);
    }
    const dimensions = ordered[0]?.length;
    if (!dimensions || ordered.some((vector) => vector === undefined || vector.length !== dimensions)) {
      throw new Error("OpenRouter returned an invalid embedding response");
    }
    return ordered;
  }
}

async function withinDeadline<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let handle: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    handle = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new SearchRerankTimeoutError());
    }, timeoutMs);
    handle.unref();
  });
  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } catch (error) {
    if (timedOut) throw new SearchRerankTimeoutError();
    throw error;
  } finally {
    clearTimeout(handle!);
  }
}

export type EmbeddingIndexer = Readonly<{
  index(listing: ListingRow): Promise<void>;
  indexMany(listings: readonly ListingRow[]): Promise<void>;
}>;

/**
 * Two deadlines, because they bound different things: `documentTimeoutMs` is the latency a
 * catalog write is willing to add for one listing, while `backfillTimeoutMs` bounds a cold
 * bulk batch that has no user waiting on it.
 */
export type EmbeddingDeadlines = Readonly<{
  documentTimeoutMs: number;
  backfillTimeoutMs: number;
}>;

export function createEmbeddingIndexer(
  db: Queryable,
  provider: EmbeddingProvider,
  model: string,
  deadlines: EmbeddingDeadlines,
): EmbeddingIndexer {
  const store = async (listing: ListingRow, contentHash: string, embedding: readonly number[]) => {
    await db.query(
      `insert into resource_embeddings (resource_id, model, content_hash, embedding)
       select $1, $2, $3, $4::double precision[]
       where exists (
         select 1 from resources
         where resources.id = $1 and resources.version = $5
       )
       on conflict (resource_id, model) do update set
         content_hash = excluded.content_hash,
         embedding = excluded.embedding,
         updated_at = now()
       where resource_embeddings.content_hash is distinct from excluded.content_hash`,
      [listing.id, model, contentHash, embedding, listing.version],
    );
  };
  return Object.freeze({
    async index(listing) {
      const contentHash = embeddingContentHash(listing);
      const cached = await db.query<{ contentHash: string } & QueryResultRow>(
        `select content_hash as "contentHash"
         from resource_embeddings
         where resource_id = $1 and model = $2`,
        [listing.id, model],
      );
      if (cached.rows[0]?.contentHash === contentHash) return;
      const vectors = await withinDeadline(deadlines.documentTimeoutMs, (signal) =>
        provider.embed([embeddingDocument(listing)], signal)
      );
      const embedding = assertVector(vectors[0]);
      await store(listing, contentHash, embedding);
    },
    async indexMany(listings) {
      const unique = [...new Map(listings.map((listing) => [listing.id, listing])).values()];
      if (unique.length === 0) return;
      const cached = await db.query<{
        resourceId: string;
        contentHash: string;
      } & QueryResultRow>(
        `select resource_id as "resourceId", content_hash as "contentHash"
         from resource_embeddings
         where model = $1 and resource_id = any($2::uuid[])`,
        [model, unique.map((listing) => listing.id)],
      );
      const byId = new Map(cached.rows.map((row) => [row.resourceId, row.contentHash]));
      const pending = unique.filter((listing) => byId.get(listing.id) !== embeddingContentHash(listing));
      for (let offset = 0; offset < pending.length; offset += EMBEDDING_BATCH_SIZE) {
        const batch = pending.slice(offset, offset + EMBEDDING_BATCH_SIZE);
        const vectors = await withinDeadline(deadlines.backfillTimeoutMs, (signal) =>
          provider.embed(batch.map(embeddingDocument), signal)
        );
        if (vectors.length !== batch.length) throw new Error("OpenRouter returned an invalid embedding response");
        await Promise.all(batch.map((listing, index) =>
          store(listing, embeddingContentHash(listing), assertVector(vectors[index]))
        ));
      }
    },
  });
}

function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length || left.length === 0) {
    throw new Error("Embedding dimensions do not match");
  }
  let leftScale = 0;
  let rightScale = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error("Embedding vector is invalid");
    leftScale = Math.max(leftScale, Math.abs(a));
    rightScale = Math.max(rightScale, Math.abs(b));
  }
  if (leftScale === 0 || rightScale === 0) throw new Error("Embedding vector is invalid");

  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]! / leftScale;
    const b = right[index]! / rightScale;
    dot += a * b;
    leftMagnitude += a * a;
    rightMagnitude += b * b;
  }
  const similarity = dot / (Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude));
  if (!Number.isFinite(similarity)) throw new Error("Embedding vector is invalid");
  return Math.max(-1, Math.min(1, similarity));
}

export type EmbeddingRankerOptions = Readonly<{
  timeoutMs: number;
  /**
   * Skip reranking queries with fewer content words than this; `0` reranks everything.
   * Measured on this corpus, semantic similarity helps long natural-language phrasings and
   * hurts terse fragments, where the lexical signal is already sharp — see eval/README.md.
   */
  minQueryWords?: number;
}>;

export function createEmbeddingRanker(
  db: Queryable,
  provider: EmbeddingProvider,
  model: string,
  options: EmbeddingRankerOptions,
): Ranker {
  const { timeoutMs, minQueryWords = 0 } = options;
  return Object.freeze({
    name: `openrouter:${model}`,
    rank(candidates: readonly SearchCandidate[], query: string): Promise<readonly SearchCandidate[]> {
      if (minQueryWords > 0 && contentWords(query).length < minQueryWords) {
        return Promise.resolve(candidates);
      }
      return withinDeadline(timeoutMs, async (signal) => {
        if (candidates.length === 0) return [];
        const window = candidates.slice(0, RERANK_WINDOW);
        const [queryEmbedding] = await provider.embed([query.slice(0, MAX_DOCUMENT_CHARS)], signal);
        const queryVector = assertVector(queryEmbedding);
        const stored = await db.query<{
          resourceId: string;
          embedding: number[];
        } & QueryResultRow>(
          `select resource_id as "resourceId", embedding
           from resource_embeddings
           where model = $1 and resource_id = any($2::uuid[])`,
          [model, window.map((candidate) => candidate.id)],
        );
        const byId = new Map(stored.rows.map((row) => [row.resourceId, assertVector(row.embedding)]));
        const ranked = window.map((candidate, index) => ({
          candidate,
          index,
          similarity: byId.has(candidate.id)
            ? cosine(queryVector, byId.get(candidate.id)!)
            : Number.NEGATIVE_INFINITY,
        })).sort((left, right) =>
          right.similarity - left.similarity || left.index - right.index
        ).map(({ candidate }) => candidate);
        return [...ranked, ...candidates.slice(RERANK_WINDOW)];
      });
    },
  });
}

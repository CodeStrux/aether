import { describe, expect, it, vi } from "vitest";

import {
  createEmbeddingIndexer,
  createEmbeddingRanker,
  embeddingContentHash,
  embeddingDocument,
  OpenRouterEmbeddingClient,
  SearchRerankTimeoutError,
} from "../src/bazaar/embeddings.js";
import type { SearchCandidate } from "../src/bazaar/search.js";

const deadlines = (documentTimeoutMs: number, backfillTimeoutMs = documentTimeoutMs) =>
  ({ documentTimeoutMs, backfillTimeoutMs });

const candidate = (id: string, name: string, score: number): SearchCandidate => ({
  id,
  network: "stellar:testnet",
  resourceUrl: `https://seller.example/${id}`,
  toolName: null,
  payTo: `GSELLER${id}`,
  type: "http",
  info: { input: { type: "http", method: "GET" } },
  inputSchema: { type: "object" },
  routeTemplate: null,
  serviceName: name,
  description: `${name} description`,
  tags: [name.toLocaleLowerCase("en-US")],
  iconUrl: null,
  mimeType: "application/json",
  paramText: "city units",
  accepts: [{ scheme: "exact", payTo: `GSELLER${id}` }],
  lastSettleTx: "a".repeat(64),
  firstSeenAt: new Date("2026-08-01T00:00:00Z"),
  lastSeenAt: new Date("2026-08-11T00:00:00Z"),
  timesSeen: 1,
  version: 3,
  delistedAt: null,
  score,
});

describe("embedding documents", () => {
  it("uses bounded public discovery text and excludes payment details", () => {
    const listing = candidate("one", "Weather Atlas", 1);
    const document = embeddingDocument(listing);

    expect(document).toContain("Weather Atlas");
    expect(document).toContain("city units");
    expect(document).not.toContain(listing.payTo);
    expect(document).not.toContain("lastSettleTx");
    expect(document.length).toBeLessThanOrEqual(12_000);
    expect(embeddingContentHash(listing)).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("OpenRouterEmbeddingClient", () => {
  it("uses the fixed embeddings endpoint and validates ordered vectors", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new OpenRouterEmbeddingClient({
      apiKey: "openrouter-test-key",
      model: "vendor/embedding-model",
      fetch: request as typeof fetch,
    });

    await expect(client.embed(["first", "second"], new AbortController().signal))
      .resolves.toEqual([[1, 0], [0, 1]]);
    expect(request).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/embeddings",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer openrouter-test-key" }),
      }),
    );
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      model: "vendor/embedding-model",
      input: ["first", "second"],
    });
  });

  it("rejects malformed vectors without reflecting the response body", async () => {
    const client = new OpenRouterEmbeddingClient({
      apiKey: "secret-key",
      model: "vendor/model",
      fetch: vi.fn(async () => new Response(JSON.stringify({
        data: [{ index: 0, embedding: [Number.NaN] }],
      }), { status: 200 })) as typeof fetch,
    });

    await expect(client.embed(["query"], new AbortController().signal))
      .rejects.toThrow("invalid embedding response");
  });

  it("stops reading an oversized streamed response at the byte limit", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
        if (pulls === 10) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = new OpenRouterEmbeddingClient({
      apiKey: "secret-key",
      model: "vendor/model",
      fetch: vi.fn(async () => new Response(body, { status: 200 })) as typeof fetch,
    });

    await expect(client.embed(["query"], new AbortController().signal))
      .rejects.toThrow("invalid embedding response");
    expect(pulls).toBeLessThanOrEqual(6);
    expect(cancelled).toBe(true);
  });
});

describe("embedding cache and reranker", () => {
  it("does not call the provider when the model/content cache is current", async () => {
    const listing = candidate("one", "Weather", 1);
    const embed = vi.fn();
    const db = {
      query: vi.fn(async () => ({
        rowCount: 1,
        rows: [{ contentHash: embeddingContentHash(listing) }],
      })),
    };
    const indexer = createEmbeddingIndexer(db as never, { embed }, "vendor/model", deadlines(50));

    await indexer.index(listing);

    expect(embed).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledOnce();
  });

  it("stores a fresh vector only for the listing version that was embedded", async () => {
    const listing = candidate("one", "Weather", 1);
    const calls: Array<{ sql: string; values?: readonly unknown[] }> = [];
    const db = {
      async query(sql: string, values?: readonly unknown[]) {
        calls.push({ sql, values });
        return /select content_hash/iu.test(sql)
          ? { rowCount: 0, rows: [] }
          : { rowCount: 1, rows: [] };
      },
    };
    const embed = vi.fn(async () => [[0.25, 0.75]]);
    const indexer = createEmbeddingIndexer(db as never, { embed }, "vendor/model", deadlines(50));

    await indexer.index(listing);

    expect(embed).toHaveBeenCalledWith([embeddingDocument(listing)], expect.any(AbortSignal));
    expect(calls[1]?.sql).toContain("resources.version = $5");
    expect(calls[1]?.values).toEqual([
      listing.id,
      "vendor/model",
      embeddingContentHash(listing),
      [0.25, 0.75],
      listing.version,
    ]);
  });

  it("backfills multiple fixture documents in a bounded provider batch", async () => {
    const listings = [candidate("one", "Weather", 1), candidate("two", "Forecast", 0.9)];
    const db = {
      query: vi.fn(async (sql: string) => /select resource_id/iu.test(sql)
        ? { rowCount: 0, rows: [] }
        : { rowCount: 1, rows: [] }),
    };
    const embed = vi.fn(async (documents: readonly string[]) =>
      documents.map((_document, index) => [index, 1])
    );
    const indexer = createEmbeddingIndexer(db as never, { embed }, "vendor/model", deadlines(50));

    await indexer.indexMany(listings);

    expect(embed).toHaveBeenCalledOnce();
    expect(embed.mock.calls[0]?.[0]).toEqual(listings.map(embeddingDocument));
    expect(db.query).toHaveBeenCalledTimes(3);
  });

  it("bounds a cold bulk batch by the backfill deadline, not the per-request one", async () => {
    const listings = [candidate("one", "Weather", 1), candidate("two", "Forecast", 0.9)];
    const db = {
      query: vi.fn(async (sql: string) => /select resource_id|select content_hash/iu.test(sql)
        ? { rowCount: 0, rows: [] }
        : { rowCount: 1, rows: [] }),
    };
    // Slower than a per-request budget would allow, faster than the backfill budget.
    const embed = vi.fn(async (documents: readonly string[]) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return documents.map((_document, index) => [index, 1]);
    });
    const indexer = createEmbeddingIndexer(db as never, { embed }, "vendor/model", deadlines(5, 5_000));

    await expect(indexer.indexMany(listings)).resolves.toBeUndefined();
    expect(embed).toHaveBeenCalledOnce();

    await expect(indexer.index(listings[0]!)).rejects.toBeInstanceOf(SearchRerankTimeoutError);
  });

  it("leaves a terse query in lexical order without calling the provider at all", async () => {
    const listings = [candidate("one", "Weather", 1), candidate("two", "Forecast", 0.9)];
    const db = { query: vi.fn() };
    const embed = vi.fn();
    const ranker = createEmbeddingRanker(
      db as never,
      { embed },
      "vendor/model",
      { timeoutMs: 50, minQueryWords: 5 },
    );

    // Four content words: "i want to" are stop words, so this is below the gate.
    await expect(ranker.rank(listings, "i want to check smog levels nearby"))
      .resolves.toEqual(listings);
    expect(embed).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  it("cosine-reranks only the lexical top 50 with stable missing-vector fallback", async () => {
    const listings = [candidate("one", "Weather", 1), candidate("two", "Forecast", 0.9)];
    const db = {
      query: vi.fn(async () => ({
        rowCount: 2,
        rows: [
          { resourceId: "one", embedding: [1, 0] },
          { resourceId: "two", embedding: [0, 1] },
        ],
      })),
    };
    const ranker = createEmbeddingRanker(
      db as never,
      { embed: vi.fn(async () => [[0, 1]]) },
      "vendor/model",
      { timeoutMs: 50 },
    );

    await expect(ranker.rank(listings, "rain tomorrow")).resolves.toEqual([
      listings[1], listings[0],
    ]);
    expect(db.query.mock.calls[0]?.[1]?.[1]).toEqual(["one", "two"]);
  });

  it("computes cosine order without overflowing on large finite vectors", async () => {
    const relevant = candidate("relevant", "Relevant", 0.9);
    const irrelevant = candidate("irrelevant", "Irrelevant", 1);
    const db = {
      query: vi.fn(async () => ({
        rowCount: 2,
        rows: [
          { resourceId: "irrelevant", embedding: [Number.MAX_VALUE, -Number.MAX_VALUE] },
          { resourceId: "relevant", embedding: [Number.MAX_VALUE, Number.MAX_VALUE] },
        ],
      })),
    };
    const ranker = createEmbeddingRanker(
      db as never,
      { embed: vi.fn(async () => [[Number.MAX_VALUE, Number.MAX_VALUE]]) },
      "vendor/model",
      { timeoutMs: 50 },
    );

    await expect(ranker.rank([irrelevant, relevant], "matching query"))
      .resolves.toEqual([relevant, irrelevant]);
  });

  it("aborts and reports a timeout instead of inventing semantic order", async () => {
    const ranker = createEmbeddingRanker(
      { query: vi.fn() } as never,
      {
        embed: (_input, signal) => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
      },
      "vendor/model",
      { timeoutMs: 5 },
    );

    await expect(ranker.rank([candidate("one", "Weather", 1)], "rain"))
      .rejects.toBeInstanceOf(SearchRerankTimeoutError);
  });
});

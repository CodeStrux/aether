import { describe, expect, it, vi } from "vitest";

import {
  InvalidDiscoveryCursorError,
  LEXICAL_RANKER,
  RANK_WEIGHTS,
  searchResources,
  type SearchCandidate,
} from "../src/bazaar/search.js";

const row = (id: string, score: number): SearchCandidate => ({
  id,
  network: "stellar:testnet",
  resourceUrl: `https://seller.example/${id}`,
  toolName: null,
  payTo: "GSELLER",
  type: "http",
  info: { input: { type: "http", method: "GET" } },
  inputSchema: { type: "object" },
  routeTemplate: null,
  serviceName: "Weather Atlas",
  description: "Current weather forecasts",
  tags: ["weather"],
  iconUrl: null,
  mimeType: "application/json",
  paramText: "city units",
  accepts: [{ scheme: "exact", network: "stellar:testnet", payTo: "GSELLER" }],
  lastSettleTx: "a".repeat(64),
  firstSeenAt: new Date("2026-08-01T00:00:00Z"),
  lastSeenAt: new Date("2026-08-11T00:00:00Z"),
  timesSeen: 3,
  version: 1,
  delistedAt: null,
  score,
});

describe("searchResources", () => {
  it("builds a parameterized content-word OR fallback behind an empty-direct guard", async () => {
    const calls: Array<{ sql: string; values?: readonly unknown[] }> = [];
    const db = {
      async query(sql: string, values?: readonly unknown[]) {
        calls.push({ sql, values });
        return /insert into search_log/i.test(sql)
          ? { rowCount: 1, rows: [] }
          : { rowCount: 0, rows: [] };
      },
    };

    await searchResources(db as never, {
      query: "I need to price a USD payment in colones",
      limit: 20,
    });

    expect(calls[0].values?.[1]).toBe("price OR USD OR payment OR colones");
    expect(calls[0].sql).toContain("fallback_query");
    expect(calls[0].sql).toContain("not exists (select 1 from direct_candidates)");
    expect(calls[0].sql).toContain("0.90 * (");
  });

  it("adds generalized expansion candidates below direct and fallback matches", async () => {
    const calls: Array<{ sql: string; values?: readonly unknown[] }> = [];
    const db = {
      async query(sql: string, values?: readonly unknown[]) {
        calls.push({ sql, values });
        return /insert into search_log/i.test(sql)
          ? { rowCount: 1, rows: [] }
          : { rowCount: 0, rows: [] };
      },
    };

    await searchResources(db as never, {
      query: "what's 250 euros in yen?",
      limit: 20,
    });

    expect(calls[0].values?.[2]).toContain("fx OR currency");
    expect(calls[0].sql).toContain("expansion_query");
    expect(calls[0].sql).toContain("expansion_candidates");
    expect(calls[0].sql).toContain("0.80 * (");
    expect(calls[0].sql.match(/not exists \(select 1 from direct_candidates\)/gu)).toHaveLength(2);
  });

  it("uses the committed PostgreSQL lexical formula and logs every successful search", async () => {
    const calls: Array<{ sql: string; values?: readonly unknown[] }> = [];
    const db = {
      async query(sql: string, values?: readonly unknown[]) {
        calls.push({ sql, values });
        if (/insert into search_log/i.test(sql)) return { rowCount: 1, rows: [] };
        return { rowCount: 3, rows: [row("one", 1), row("two", 0.8), row("three", 0.6)] };
      },
    };

    const result = await searchResources(db as never, {
      query: "weather by city",
      type: "http",
      network: "stellar:testnet",
      limit: 2,
    });

    expect(RANK_WEIGHTS).toEqual({ lexical: 0.55, trgm: 0.20, recency: 0.15, popularity: 0.10 });
    expect(result.items.map((item) => item.id)).toEqual(["one", "two"]);
    expect(result.partialResults).toBe(true);
    expect(result.cursor).toEqual(expect.any(String));
    expect(calls[0].sql).toContain("websearch_to_tsquery");
    expect(calls[0].sql).toContain("similarity(coalesce(service_name, '')");
    expect(calls[0].sql).toContain("similarity(coalesce(tool_name");
    expect(calls[0].sql).toContain("0.55 * ts_rank_cd");
    expect(calls[0].sql).toContain("0.20 * greatest");
    expect(calls[0].sql).toContain("0.15 * power(0.5");
    expect(calls[0].sql).toContain("0.10 * ln(1 + times_seen)");
    expect(calls[0].sql).toContain("order by score desc nulls last");
    expect(calls[0].sql).toContain("delisted_at is null");
    expect(calls[1]).toMatchObject({
      values: ["weather by city", "stellar:testnet", ["one", "two"], 1, true],
    });
  });

  it("round-trips an opaque cursor and marks a terminal page complete", async () => {
    const offsets: number[] = [];
    const db = {
      async query(sql: string, values?: readonly unknown[]) {
        if (/insert into search_log/i.test(sql)) return { rowCount: 1, rows: [] };
        const offset = Number(values?.at(-1));
        offsets.push(offset);
        return offset === 0
          ? { rowCount: 2, rows: [row("one", 1), row("two", 0.8)] }
          : { rowCount: 1, rows: [row("two", 0.8)] };
      },
    };
    const first = await searchResources(db as never, { query: "weather", limit: 1 });
    const second = await searchResources(db as never, {
      query: "weather",
      limit: 1,
      cursor: first.cursor!,
    });

    expect(offsets).toEqual([0, 1]);
    expect(second).toMatchObject({ partialResults: false, cursor: null });
  });

  it("treats a cursor bound to another query or filter set as a fresh page", async () => {
    const offsets: number[] = [];
    const db = {
      async query(sql: string, values?: readonly unknown[]) {
        if (/insert into search_log/i.test(sql)) return { rowCount: 1, rows: [] };
        offsets.push(Number(values?.at(-1)));
        return { rowCount: 2, rows: [row("one", 1), row("two", 0.8)] };
      },
    };
    const first = await searchResources(db as never, { query: "weather", type: "http", limit: 1 });
    await searchResources(db as never, {
      query: "foreign exchange",
      type: "mcp",
      limit: 1,
      cursor: first.cursor!,
    });

    expect(offsets).toEqual([0, 0]);
  });

  it("rejects malformed cursor data", async () => {
    const db = { query: vi.fn() };

    await expect(searchResources(db as never, {
      query: "weather",
      limit: 20,
      cursor: "not-base64-json",
    })).rejects.toBeInstanceOf(InvalidDiscoveryCursorError);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("falls back to lexical ordering and honestly marks ranker degradation", async () => {
    const db = {
      async query(sql: string) {
        return /insert into search_log/i.test(sql)
          ? { rowCount: 1, rows: [] }
          : { rowCount: 1, rows: [row("one", 1)] };
      },
    };
    const degradedRanker = {
      name: "broken",
      rank: vi.fn(async () => { throw new Error("unavailable"); }),
    };

    const result = await searchResources(
      db as never,
      { query: "weather", limit: 20 },
      degradedRanker,
    );

    expect(LEXICAL_RANKER.name).toBe("lexical-identity");
    expect(result.items.map((item) => item.id)).toEqual(["one"]);
    expect(result.partialResults).toBe(true);
  });

  it("does not discard ranked results when search logging degrades", async () => {
    const db = {
      async query(sql: string) {
        if (/insert into search_log/i.test(sql)) throw new Error("audit disk full");
        return { rowCount: 1, rows: [row("one", 1)] };
      },
    };

    await expect(searchResources(db as never, {
      query: "weather",
      limit: 20,
    })).resolves.toMatchObject({
      items: [expect.objectContaining({ id: "one" })],
      partialResults: true,
      cursor: null,
    });
  });
});

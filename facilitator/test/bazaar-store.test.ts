import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { runMigrations } from "../src/db/migrate.js";
import { createBazaarStore, type ListingInput } from "../src/bazaar/store.js";

const databaseUrl = process.env.DATABASE_URL;
const dbDescribe = databaseUrl ? describe : describe.skip;

const listing = (overrides: Partial<ListingInput> = {}): ListingInput => ({
  network: "stellar:testnet",
  resourceUrl: "https://seller.example/convert",
  toolName: null,
  payTo: "GSELLERONE",
  type: "http",
  info: { input: { type: "http", method: "GET" } },
  inputSchema: { type: "object" },
  routeTemplate: null,
  serviceName: "FX Atlas",
  description: "Convert currencies",
  tags: ["fx", "currency"],
  iconUrl: null,
  mimeType: "application/json",
  paramText: "source destination currency",
  accepts: [{ scheme: "exact", network: "stellar:testnet", payTo: "GSELLERONE" }],
  settleTx: "a".repeat(64),
  payloadHash: "b".repeat(64),
  eventReason: null,
  ...overrides,
});

const storedListing = (input: ListingInput) => ({
  id: "ef88368a-d7e9-4119-a79f-82a3e5816952",
  network: input.network,
  resourceUrl: input.resourceUrl,
  toolName: input.toolName,
  payTo: input.payTo,
  type: input.type,
  info: input.info,
  inputSchema: input.inputSchema,
  routeTemplate: input.routeTemplate,
  serviceName: input.serviceName,
  description: input.description,
  tags: input.tags,
  iconUrl: input.iconUrl,
  mimeType: input.mimeType,
  paramText: input.paramText,
  accepts: input.accepts,
  lastSettleTx: "c".repeat(64),
  firstSeenAt: new Date("2026-08-01T00:00:00Z"),
  lastSeenAt: new Date("2026-08-12T00:00:00Z"),
  timesSeen: 2,
  version: 2,
  delistedAt: null,
});

describe("Bazaar store query construction", () => {
  it("deduplicates rejection events for completed-settlement replays", async () => {
    const query = vi.fn(async () => ({ rowCount: 1, rows: [] }));
    const store = createBazaarStore({ query } as never);

    await store.recordRejected("bazaar_schema_invalid", "a".repeat(64), "b".repeat(64));

    expect(query.mock.calls[0][0]).toContain("on conflict do nothing");
  });

  it("keeps the newest listing unchanged on a historical settlement replay", async () => {
    const replay = listing({ settleTx: "a".repeat(64), description: "stale metadata" });
    const current = storedListing(replay);
    const calls: string[] = [];
    const queryable = {
      async query(sql: string) {
        calls.push(sql);
        if (/insert into resources/i.test(sql)) return { rowCount: 0, rows: [] };
        if (/from resources/i.test(sql) && /for update/i.test(sql)) {
          return { rowCount: 1, rows: [current] };
        }
        if (/from listing_events/i.test(sql)) return { rowCount: 1, rows: [{ seen: true }] };
        if (/update resources/i.test(sql)) throw new Error("historical replay attempted an update");
        return { rowCount: 0, rows: [] };
      },
    };

    await expect(createBazaarStore(queryable as never).upsert(replay)).resolves.toEqual({
      listing: current,
      event: "unchanged",
    });
    expect(calls.some((sql) => /update resources/i.test(sql))).toBe(false);
  });

  it("encodes accepts as JSONB instead of a PostgreSQL array", async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const queryable = {
      async query(sql: string, values?: unknown[]) {
        calls.push({ sql, values });
        return /insert into resources/i.test(sql)
          ? { rowCount: 1, rows: [{ id: crypto.randomUUID() }] }
          : { rowCount: 1, rows: [] };
      },
    };
    const input = listing();

    await createBazaarStore(queryable as never).upsert(input);

    expect(calls[0].values?.[14]).toBe(JSON.stringify(input.accepts));
  });

  it("parameterizes all seven list filters and excludes delisted resources", async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const queryable = {
      async query(sql: string, values?: unknown[]) {
        calls.push({ sql, values });
        return /count\(\*\)/i.test(sql)
          ? { rowCount: 1, rows: [{ total: 0 }] }
          : { rowCount: 0, rows: [] };
      },
    };
    const store = createBazaarStore(queryable as never);

    await store.list({
      type: "mcp",
      payTo: "GPAYEE",
      scheme: "exact",
      network: "stellar:testnet",
      extensions: "bazaar",
      limit: 7,
      offset: 11,
    });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.sql).toContain("delisted_at is null");
      expect(call.sql).toContain("type =");
      expect(call.sql).toContain("pay_to =");
      expect(call.sql).toContain("jsonb_array_elements(accepts)");
      expect(call.sql).toContain("network =");
    }
    expect(calls[1].values).toEqual([
      "mcp", "GPAYEE", "exact", "stellar:testnet", 7, 11,
    ]);
  });

  it("returns no rows for an extension other than Bazaar", async () => {
    const calls: string[] = [];
    const store = createBazaarStore({
      async query(sql: string) {
        calls.push(sql);
        return /count\(\*\)/i.test(sql)
          ? { rowCount: 1, rows: [{ total: 0 }] }
          : { rowCount: 0, rows: [] };
      },
    } as never);

    await store.list({ extensions: "other", limit: 20, offset: 0 });

    expect(calls.every((sql) => sql.includes("false"))).toBe(true);
  });
});

if (!databaseUrl) console.warn("SKIP Bazaar store Postgres tests: DATABASE_URL is not set");

dbDescribe("Bazaar store (Postgres; requires DATABASE_URL)", () => {
  it("updates one identity by new settle tx and separates another payTo", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, new URL("../migrations", import.meta.url).pathname);
    const client = await pool.connect();
    try {
      await client.query("begin");
      const store = createBazaarStore(client);
      const resourceUrl = `https://${crypto.randomUUID()}.example/convert`;
      const first = await store.upsert(listing({ resourceUrl }));
      const replay = await store.upsert(listing({ resourceUrl }));
      const updated = await store.upsert(listing({
        resourceUrl,
        settleTx: "c".repeat(64),
        description: "Updated conversion",
      }));
      const historicalReplay = await store.upsert(listing({ resourceUrl }));
      await store.upsert(listing({
        resourceUrl,
        settleTx: "d".repeat(64),
        payTo: "GSELLERTWO",
      }));

      expect(first.event).toBe("created");
      expect(replay.event).toBe("unchanged");
      expect(updated).toMatchObject({ event: "updated", listing: { version: 2, timesSeen: 2 } });
      expect(historicalReplay).toMatchObject({
        event: "unchanged",
        listing: { version: 2, timesSeen: 2, description: "Updated conversion" },
      });
      const result = await store.list({ limit: 20, offset: 0 });
      expect(result.items.filter((item) => item.resourceUrl === resourceUrl)).toHaveLength(2);
    } finally {
      await client.query("rollback");
      client.release();
      await pool.end();
    }
  });
});

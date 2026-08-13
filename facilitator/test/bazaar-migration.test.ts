import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { runMigrations } from "../src/db/migrate.js";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));
const databaseUrl = process.env.DATABASE_URL;
const dbDescribe = databaseUrl ? describe : describe.skip;

describe("Bazaar migration contract", () => {
  it("declares the catalog tables, identity, and PostgreSQL search indexes", async () => {
    const sql = await readFile(new URL("../migrations/002_bazaar.sql", import.meta.url), "utf8");

    expect(sql).toContain("create extension if not exists pg_trgm");
    expect(sql).toContain("create table if not exists resources");
    expect(sql).toContain("coalesce(tool_name, '')");
    expect(sql).toContain("search_tsv tsvector generated always as");
    expect(sql).toContain("using gin (search_tsv)");
    expect(sql).toContain("service_name gin_trgm_ops");
    expect(sql).toContain("create table if not exists listing_events");
    expect(sql).toContain("listing_events_rejected_settlement_idx");
    expect(sql).toContain("listing_events_catalog_settlement_idx");
    expect(sql).toContain("create table if not exists moderation_actions");
    expect(sql).toContain("create table if not exists search_log");
  });

  it("stores provider/model-scoped vectors without requiring a database extension", async () => {
    const sql = await readFile(new URL("../migrations/004_resource_embeddings.sql", import.meta.url), "utf8");

    expect(sql).toContain("create table if not exists resource_embeddings");
    expect(sql).toContain("embedding double precision[]");
    expect(sql).toContain("primary key (resource_id, model)");
    expect(sql).not.toContain("vector(");
  });
});

if (!databaseUrl) {
  console.warn("SKIP Bazaar migration Postgres test: DATABASE_URL is not set");
}

dbDescribe("Bazaar migration (Postgres; requires DATABASE_URL)", () => {
  it("generates weighted search text and enforces the payTo-separated identity", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, migrationDirectory);
    const client = await pool.connect();
    try {
      await client.query("begin");
      const base = [
        "stellar:testnet",
        `https://migration-${crypto.randomUUID()}.example/weather`,
        "weather_now",
        "GONE",
        "mcp",
        { input: { type: "mcp", toolName: "weather_now", inputSchema: {} } },
        { type: "object" },
        "Weather Atlas",
        "Current forecasts",
        ["weather forecast", "forecast"],
        "city units",
        JSON.stringify([{ scheme: "exact", network: "stellar:testnet" }]),
        "a".repeat(64),
      ] as const;
      const insert = `
        insert into resources (
          network, resource_url, tool_name, pay_to, type, info, input_schema,
          service_name, description, tags, param_text, accepts, last_settle_tx
        ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        returning id, search_tsv::text
      `;
      const first = await client.query(insert, [...base]);
      expect(first.rows[0].search_tsv).toContain("weather");

      await client.query("savepoint duplicate_identity");
      await expect(client.query(insert, [...base])).rejects.toMatchObject({ code: "23505" });
      await client.query("rollback to savepoint duplicate_identity");

      await client.query(insert, [...base.slice(0, 3), "GTWO", ...base.slice(4)]);
      const count = await client.query(
        "select count(*)::int as count from resources where resource_url = $1",
        [base[1]],
      );
      expect(count.rows[0].count).toBe(2);
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
      await pool.end();
    }
  });
});

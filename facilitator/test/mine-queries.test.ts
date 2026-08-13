import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { mineQueryCandidates, toJsonLines } from "../../eval/mine-queries.ts";
import { runMigrations } from "../src/db/migrate.js";

describe("mineQueryCandidates", () => {
  it("emits labeling-shaped zero-result and low-rank-click candidates", async () => {
    const query = vi.fn(async () => ({
      rowCount: 2,
      rows: [
        { query: "unanswered phrase", class: "mined-zero-result" },
        { query: "buried useful result", class: "mined-low-rank-click" },
      ],
    }));

    const candidates = await mineQueryCandidates({ query } as never, 20);

    expect(query.mock.calls[0]?.[0]).toContain("array_position(result_ids, chosen_resource_id)");
    expect(query.mock.calls[0]?.[1]).toEqual([3, 20]);
    expect(candidates).toEqual([
      { query: "unanswered phrase", class: "mined-zero-result", judgments: {} },
      { query: "buried useful result", class: "mined-low-rank-click", judgments: {} },
    ]);
    expect(toJsonLines(candidates)).toBe(
      '{"query":"unanswered phrase","class":"mined-zero-result","judgments":{}}\n' +
      '{"query":"buried useful result","class":"mined-low-rank-click","judgments":{}}\n',
    );
  });

  it.each([0, 501, 1.5])("rejects an unsafe limit: %s", async (limit) => {
    await expect(mineQueryCandidates({ query: vi.fn() } as never, limit)).rejects.toThrow("limit");
  });
});

const databaseUrl = process.env.DATABASE_URL;
const dbDescribe = databaseUrl ? describe : describe.skip;

dbDescribe("mineQueryCandidates (Postgres; seeded search_log)", () => {
  it("excludes top-rank clicks and ordinary result rows", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, new URL("../migrations", import.meta.url).pathname);
    const client = await pool.connect();
    const prefix = `mine-${crypto.randomUUID()}`;
    const chosen = crypto.randomUUID();
    try {
      await client.query("begin");
      await client.query(
        `insert into resources (
           id, network, resource_url, pay_to, type, info, input_schema,
           accepts, last_settle_tx
         ) values ($1, 'stellar:testnet', $2, 'GMINER', 'http', $3, $4, $5, $6)`,
        [
          chosen,
          `https://miner.example/${prefix}`,
          { input: { type: "http", method: "GET" } },
          { type: "object" },
          JSON.stringify([{ scheme: "exact", network: "stellar:testnet", payTo: "GMINER" }]),
          "a".repeat(64),
        ],
      );
      const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), chosen];
      await client.query(
        `insert into search_log (query, result_ids, top_score, partial, chosen_resource_id)
         values
           ($1, '{}', null, false, null),
           ($1, '{}', null, false, null),
           ($2, $5::uuid[], 0.5, false, $4),
           ($3, array[$4]::uuid[], 1, false, $4),
           ($6, array[$4]::uuid[], 1, false, null)`,
        [
          `${prefix}-zero`,
          `${prefix}-low`,
          `${prefix}-top`,
          chosen,
          ids,
          `${prefix}-ordinary`,
        ],
      );

      const candidates = await mineQueryCandidates(client, 500);
      expect(candidates).toContainEqual({
        query: `${prefix}-zero`, class: "mined-zero-result", judgments: {},
      });
      expect(candidates).toContainEqual({
        query: `${prefix}-low`, class: "mined-low-rank-click", judgments: {},
      });
      expect(candidates.some(({ query }) => query === `${prefix}-top`)).toBe(false);
      expect(candidates.some(({ query }) => query === `${prefix}-ordinary`)).toBe(false);
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
      await pool.end();
    }
  });
});

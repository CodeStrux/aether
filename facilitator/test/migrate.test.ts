import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runMigrations } from "../src/db/migrate.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirectories.splice(0).map((dir) => rm(dir, { recursive: true })),
  );
});

describe("runMigrations", () => {
  it("applies SQL files once in lexical order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aether-migrations-"));
    tempDirectories.push(dir);
    await Promise.all([
      writeFile(join(dir, "010_second.sql"), "select 10;"),
      writeFile(join(dir, "001_first.sql"), "select 1;"),
      writeFile(join(dir, "005_skip.sql"), "select 5;"),
      writeFile(join(dir, "README.txt"), "not SQL"),
    ]);

    const applied = new Set(["005_skip.sql"]);
    const recorded: string[] = [];
    const executed: string[] = [];
    const client = {
      async query(sql: string, values?: unknown[]) {
        if (sql.startsWith("select 1 from schema_migrations")) {
          return { rowCount: applied.has(String(values?.[0])) ? 1 : 0 };
        }
        if (sql.startsWith("insert into schema_migrations")) {
          const name = String(values?.[0]);
          applied.add(name);
          recorded.push(name);
        } else if (!["begin", "commit", "rollback"].includes(sql)) {
          executed.push(sql);
        }
        return { rowCount: 0 };
      },
      release() {},
    };
    const pool = {
      async query() {
        return { rowCount: 0 };
      },
      async connect() {
        return client;
      },
    } as unknown as Pool;
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runMigrations(pool, dir);
    await runMigrations(pool, dir);

    expect(executed).toEqual(["select 1;", "select 10;"]);
    expect(recorded).toEqual(["001_first.sql", "010_second.sql"]);
  });
});

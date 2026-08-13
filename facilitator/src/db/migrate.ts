import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Pool } from "pg";

export async function runMigrations(pool: Pool, dir: string): Promise<void> {
  await pool.query(`
    create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )
  `);

  const names = (await readdir(dir))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const name of names) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const existing = await client.query(
        "select 1 from schema_migrations where name = $1",
        [name],
      );
      if (existing.rowCount) {
        await client.query("commit");
        console.log(`migration ${name}: skipped`);
        continue;
      }

      await client.query(await readFile(join(dir, name), "utf8"));
      await client.query("insert into schema_migrations(name) values ($1)", [
        name,
      ]);
      await client.query("commit");
      console.log(`migration ${name}: applied`);
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await runMigrations(
      pool,
      fileURLToPath(new URL("../../migrations", import.meta.url)),
    );
  } finally {
    await pool.end();
  }
}

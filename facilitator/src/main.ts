import { serve } from "@hono/node-server";
import { Pool } from "pg";
import { z } from "zod";

import { createApp } from "./app.js";

const port = z.coerce
  .number()
  .int()
  .min(1)
  .max(65_535)
  .default(8402)
  .parse(process.env.PORT);
const databaseUrl = process.env.DATABASE_URL;
const pool = databaseUrl ? new Pool({ connectionString: databaseUrl }) : undefined;
const app = createApp({
  checkDb: pool
    ? async () => {
        await pool.query("select 1");
      }
    : undefined,
});

serve({ fetch: app.fetch, port }, () => {
  console.log(`x402-stellar-facilitator listening on :${port}`);
});

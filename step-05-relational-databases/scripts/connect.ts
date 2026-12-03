import { neonConfig, Pool } from "@neondatabase/serverless";
import type { Db } from "./lib.ts";

/**
 * Connects to Neon from Node over a WebSocket (the migrations need several
 * statements on one connection, which Neon's HTTP mode does not allow).
 * The connection string comes from the DATABASE_URL environment variable, which
 * `npm run db:migrate` loads from .dev.vars. It is never printed.
 */
export async function connect(): Promise<{ db: Db; close: () => Promise<void> }> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Put it in .dev.vars (see .dev.vars.example).");
  neonConfig.webSocketConstructor = WebSocket; // built into Node 22 and later
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect(); // one connection, so BEGIN and COMMIT belong together
  const db: Db = {
    exec: async (sql) => {
      await client.query(sql);
    },
    query: async (sql, params) => ({ rows: (await client.query(sql, params)).rows }),
  };
  return {
    db,
    close: async () => {
      client.release();
      await pool.end();
    },
  };
}

import pg from "pg";
import type { Db } from "./lib.ts";

/**
 * Connects to Neon from Node with the standard Postgres driver, as the OWNER role
 * (migrations need several statements on one connection, and they change tables).
 * The connection string comes from the DATABASE_URL environment variable, which
 * `npm run db:migrate` loads from .dev.vars. It is never printed.
 */
export async function connect(): Promise<{ db: Db; close: () => Promise<void> }> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Put it in .dev.vars (see .dev.vars.example).");
  const client = new pg.Client({ connectionString: url });
  await client.connect(); // one connection, so BEGIN and COMMIT belong together
  const db: Db = {
    exec: async (sql) => {
      await client.query(sql);
    },
    query: async (sql, params) => ({ rows: (await client.query(sql, params)).rows }),
  };
  return { db, close: () => client.end() };
}

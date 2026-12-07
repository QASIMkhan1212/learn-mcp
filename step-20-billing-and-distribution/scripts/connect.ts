import pg from "pg";
import type { Db } from "./lib.ts";

/**
 * Every tenant database has its own owner connection string: DATABASE_URL (the shared
 * one) and DATABASE_URL_<NAME> for each dedicated one, e.g. DATABASE_URL_ENTERPRISE.
 * `databaseVariables()` lists the ones that are set.
 */
export const databaseVariables = (): string[] => Object.keys(process.env).filter((k) => k === "DATABASE_URL" || k.startsWith("DATABASE_URL_")).sort();

/**
 * Connects to Neon from Node with the standard Postgres driver, as the OWNER role
 * (migrations need several statements on one connection, and they change tables).
 * The connection string comes from the DATABASE_URL environment variable, which
 * `npm run db:migrate` loads from .dev.vars. It is never printed.
 */
export async function connect(variable = "DATABASE_URL"): Promise<{ db: Db; close: () => Promise<void> }> {
  const url = process.env[variable];
  if (!url) throw new Error(`${variable} is not set. Put it in .dev.vars (see .dev.vars.example).`);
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

import { neon } from "@neondatabase/serverless";

export type Row = Record<string, unknown>;

/**
 * The only way the server talks to Postgres: SQL text with $1, $2 placeholders
 * plus a list of values. Values travel separately from the text, so a value can
 * never be read as SQL (this is what stops SQL injection).
 */
export type Sql = (text: string, params?: readonly unknown[]) => Promise<Row[]>;

/**
 * Neon's HTTP driver: one HTTPS request per query, no connection to keep open.
 * That suits a Worker, which may be stopped at any moment. (Step 6 moves to
 * Hyperdrive and transactions.)
 */
export function neonSql(connectionString: string): Sql {
  const client = neon(connectionString);
  return async (text, params = []) => (await client.query(text, [...params])) as Row[];
}

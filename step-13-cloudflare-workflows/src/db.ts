import { Client } from "pg";

export type Row = Record<string, unknown>;

/**
 * The only way tools talk to Postgres: SQL text with $1, $2 placeholders plus a list
 * of values. Values travel separately from the text, so a value can never be read as
 * SQL (this is what stops SQL injection).
 */
export type Sql = (text: string, params?: readonly unknown[]) => Promise<Row[]>;

/** One open connection. `Connect` opens one; `forTenant` is the only caller. */
export interface Conn {
  query(text: string, params?: unknown[]): Promise<{ rows: Row[] }>;
  end(): Promise<void>;
}
export type Connect = () => Promise<Conn>;

/**
 * Connects through Hyperdrive. Hyperdrive keeps a pool of warm connections to Neon close
 * to the Worker, so a request does not pay for a fresh TCP + TLS + login every time and
 * many Workers cannot exhaust Postgres's connection limit. It hands the pool out per
 * TRANSACTION, which is why the company must be set with a transaction-local setting
 * (see forTenant), never with a session-level SET.
 */
export function hyperdriveConnect(hyperdrive: Hyperdrive): Connect {
  return async () => {
    const client = new Client({ connectionString: hyperdrive.connectionString });
    await client.connect();
    return { query: async (text, params) => ({ rows: (await client.query(text, params)).rows as Row[] }), end: () => client.end() };
  };
}

export interface TenantOptions {
  /** Open the transaction READ ONLY, so a read tool cannot write even if its SQL has a bug. */
  readOnly?: boolean;
}

/**
 * Runs `fn` as ONE company, in ONE transaction. This is the only door to business data.
 *
 *  1. BEGIN a transaction.
 *  2. set_config('app.tenant_id', <company>, true). The `true` makes the setting local
 *     to this transaction: it vanishes at COMMIT or ROLLBACK, so a pooled connection
 *     can never carry one company's id into the next request (book lesson 19.9). The
 *     company is a $1 parameter, never glued into the SQL text.
 *  3. Run the tool's queries. Row-level security now shows only this company's rows.
 *  4. COMMIT, or ROLLBACK if anything threw.
 *
 * `orgId` must come from the verified token (identity.orgId), never from tool input.
 */
export async function forTenant<T>(connect: Connect, orgId: string, fn: (sql: Sql) => Promise<T>, options: TenantOptions = {}): Promise<T> {
  if (!orgId) throw new Error("forTenant needs a company id");
  const conn = await connect();
  try {
    await conn.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      await conn.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      // A runaway query must not hold a pooled connection for long.
      await conn.query("SELECT set_config('statement_timeout', '8000', true)");
      const result = await fn(async (text, params = []) => (await conn.query(text, [...params])).rows);
      await conn.query("COMMIT");
      return result;
    } catch (error) {
      await conn.query("ROLLBACK").catch(() => undefined); // keep the original error
      throw error;
    }
  } finally {
    await conn.end().catch(() => undefined);
  }
}

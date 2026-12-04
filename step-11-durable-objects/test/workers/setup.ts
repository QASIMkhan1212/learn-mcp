import { vi } from "vitest";

// Replace the Postgres driver with a recording stand-in, for every Worker test. Our own
// db.ts (forTenant included) stays real, so the tests see the BEGIN, set_config and COMMIT
// it sends. The stub answers by looking at the SQL text, and remembers which database
// (shared or enterprise) each connection was opened to.
vi.mock("pg", async () => {
  const { stubSql, databaseOf } = await import("./stub-sql");
  const { env } = await import("cloudflare:workers");
  class Client {
    private session: { database: string; org: string | null };
    constructor(options: { connectionString: string }) {
      this.session = { database: databaseOf(options.connectionString, env.HYPERDRIVE_ENTERPRISE.connectionString), org: null };
    }
    async connect() {}
    async query(text: string, params?: unknown[]) {
      return { rows: await stubSql(text, params ?? [], this.session) };
    }
    async end() {}
  }
  return { Client, default: { Client } };
});

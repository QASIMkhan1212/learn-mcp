import { vi } from "vitest";

// Replace the Postgres driver with a recording stand-in, for every Worker test. Our own
// db.ts (forTenant included) stays real, so the tests see the BEGIN, set_config and COMMIT
// it sends. The stub answers by looking at the SQL text.
vi.mock("pg", async () => {
  const { stubSql } = await import("./stub-sql");
  class Client {
    async connect() {}
    async query(text: string, params?: unknown[]) {
      return { rows: await stubSql(text, params ?? []) };
    }
    async end() {}
  }
  return { Client, default: { Client } };
});

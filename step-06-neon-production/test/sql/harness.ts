// Builds a real Postgres (PGlite, in-process) with every migration applied and two
// seeded companies, and a Connect function that behaves like Hyperdrive + the connector
// role: every connection runs as stockroom_connector, which row-level security applies to.
import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyMigrations, seedCompany, type Db } from "../../scripts/lib";
import type { Connect } from "../../src/db";

export const ORG_A = "org_company_aaaa";
export const ORG_B = "org_company_bbbb";
/** Every name of company B starts with this, so a leak is easy to spot in any result. */
export const MARKER = "B-SECRET-";

const dir = join(import.meta.dirname, "..", "..", "db", "migrations");
export const migrationFiles = readdirSync(dir).map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));

export interface TestDatabase {
  pg: PGlite;
  /** Runs as the owner (a superuser here, like neon_superuser: it bypasses row-level security). */
  owner: Db;
  /** Opens a connection as the least-privilege connector role, like the Worker through Hyperdrive. */
  connect: Connect;
}

export async function buildDatabase(): Promise<TestDatabase> {
  const pg = new PGlite();
  const owner: Db = { exec: async (sql) => void (await pg.exec(sql)), query: (sql, params) => pg.query(sql, params) };
  await applyMigrations(owner, migrationFiles);
  await seedCompany(owner, ORG_A);
  await seedCompany(owner, ORG_B);
  // Make company B's data unmistakable.
  await pg.exec(`
    UPDATE customers SET name = '${MARKER}' || customer_id WHERE org_id = '${ORG_B}';
    UPDATE products  SET name = '${MARKER}' || product_id  WHERE org_id = '${ORG_B}';
    UPDATE staging.flat_sales SET customer_name = '${MARKER}' || customer_name WHERE org_id = '${ORG_B}';
    UPDATE staging.sales_1nf  SET customer_name = '${MARKER}' || customer_name WHERE org_id = '${ORG_B}';
    UPDATE staging.orders_2nf SET customer_name = '${MARKER}' || customer_name WHERE org_id = '${ORG_B}';
    -- An order that exists only in company B.
    INSERT INTO orders (org_id, order_id, customer_id, ordered_at) VALUES ('${ORG_B}', 9001, 1, '2026-11-30');
    INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('${ORG_B}', 9001, 1, 1, 1, 5);
  `);
  const connect: Connect = async () => {
    await pg.exec("SET ROLE stockroom_connector");
    return {
      query: async (text, params) => ({ rows: (await pg.query(text, params)).rows as Record<string, unknown>[] }),
      // A pooled connection is reused: ending only hands it back. Anything set at SESSION
      // level would stay on it (that is exactly the bug the matrix hunts for).
      end: async () => void (await pg.exec("RESET ROLE")),
    };
  };
  return { pg, owner, connect };
}

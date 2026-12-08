// Builds a real Postgres (PGlite, in-process) with every migration applied and two
// seeded companies (Stockroom Inventory), and a Connect function that behaves like Hyperdrive + the connector
// role: every connection runs as stockroom_connector, which row-level security applies to.
import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyMigrations, seedCompany, type Db } from "../../scripts/lib";
import type { Connect } from "../../src/db";

export const ORG_A = "org_company_aaaa";
export const ORG_B = "org_company_bbbb";
/** An enterprise company (its own database) and a decoy that shares that database in the matrix. */
export const ORG_E = "org_enterprise_eeee";
export const ORG_DECOY = "org_decoy_dddddddd";
/** Every name of company B starts with this, so a leak is easy to spot in any result. */
export const MARKER = "B-SECRET-";

const dir = join(import.meta.dirname, "..", "..", "db", "migrations");
export const migrationFiles = readdirSync(dir).map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));

export interface TestDatabase {
  pg: PGlite;
  /** The company the matrix acts as, and the company whose data it must never see. */
  self: string;
  other: string;
  /** Runs as the owner (a superuser here, like neon_superuser: it bypasses row-level security). */
  owner: Db;
  /** Opens a connection as the least-privilege connector role, like the Worker through Hyperdrive. */
  connect: Connect;
}

/** `orgs[0]` is the company that acts; `orgs[1]` (marked with MARKER) is the one that must stay hidden. */
export async function buildDatabase(orgs: [string, string, ...string[]] = [ORG_A, ORG_B]): Promise<TestDatabase> {
  const [self, other] = orgs;
  const pg = new PGlite();
  const owner: Db = { exec: async (sql) => void (await pg.exec(sql)), query: (sql, params) => pg.query(sql, params) };
  await applyMigrations(owner, migrationFiles);
  for (const org of orgs) await seedCompany(owner, org);
  // Make company B's data unmistakable, and give it things only it has.
  await pg.exec(`
    UPDATE suppliers SET name = '${MARKER}' || supplier_id, note = '${MARKER}note' WHERE org_id = '${other}';
    UPDATE products  SET name = '${MARKER}' || product_id  WHERE org_id = '${other}';
    UPDATE stock_movements SET note = '${MARKER}movement' WHERE org_id = '${other}';
    -- A purchase order that exists only in company B (id 9001), with its note and a line.
    INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, created_by, approved_by, note) OVERRIDING SYSTEM VALUE SELECT '${other}', 9001, min(supplier_id), 'approved', 'someone', 'someone-else', '${MARKER}po-note' FROM suppliers WHERE org_id = '${other}';
    INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) SELECT '${other}', 9001, 1, min(product_id), 5, 5 FROM products WHERE org_id = '${other}';
    -- The other company is on the enterprise tier and has its own settings.
    INSERT INTO tenants (org_id, tier, db_binding) VALUES ('${other}', 'enterprise', '${MARKER}binding');
    UPDATE company_settings SET currency = 'ZZB', approval_limit = 777777 WHERE org_id = '${other}';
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
  return { pg, self, other, owner, connect };
}

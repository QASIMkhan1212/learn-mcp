// Builds a real Postgres (PGlite, in-process) with every migration applied and two
// seeded companies, and a Connect function that behaves like Hyperdrive + the connector
// role: every connection runs as stockroom_connector, which row-level security applies to.
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyMigrations, seedCompany, type Db } from "../../scripts/lib";
import type { Connect } from "../../src/db";
import { testEmbedder } from "../../src/embed";
import { embedCompany, PROFILES } from "../../scripts/corpus";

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
  const pg = new PGlite({ extensions: { vector } });
  const owner: Db = { exec: async (sql) => void (await pg.exec(sql)), query: (sql, params) => pg.query(sql, params) };
  await applyMigrations(owner, migrationFiles);
  for (const org of orgs) await seedCompany(owner, org);
  // Search data: the first company gets the first sample policy set, the second the other one,
  // so the two companies have DIFFERENT rules (a 15% and an 8% discount limit). Embedded with
  // the offline test embedder.
  for (const [i, org] of orgs.entries()) if (i < PROFILES.length) await embedCompany(owner, org, PROFILES[i] ?? PROFILES[0], testEmbedder());
  // Make company B's data unmistakable.
  await pg.exec(`
    UPDATE customers SET name = '${MARKER}' || customer_id WHERE org_id = '${other}';
    UPDATE products  SET name = '${MARKER}' || product_id  WHERE org_id = '${other}';
    UPDATE staging.flat_sales SET customer_name = '${MARKER}' || customer_name WHERE org_id = '${other}';
    UPDATE staging.sales_1nf  SET customer_name = '${MARKER}' || customer_name WHERE org_id = '${other}';
    UPDATE staging.orders_2nf SET customer_name = '${MARKER}' || customer_name WHERE org_id = '${other}';
    UPDATE policy_documents SET title = '${MARKER}' || title WHERE org_id = '${other}';
    -- An order that exists only in company B.
    INSERT INTO orders (org_id, order_id, customer_id, ordered_at) VALUES ('${other}', 9001, 1, '2026-11-30');
    INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('${other}', 9001, 1, 1, 1, 5);
    -- The other company is on the enterprise tier and has its own settings.
    INSERT INTO tenants (org_id, tier, db_binding) VALUES ('${other}', 'enterprise', '${MARKER}binding');
    INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold) VALUES ('${other}', 'ZZB', 7, 777777);
    INSERT INTO company_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, version) VALUES ('${other}', 888888, ARRAY['${MARKER}term'], ARRAY['${MARKER}step'], 5);
    -- An import that exists only in company B (its note and its rows carry the marker).
    INSERT INTO imports (org_id, import_id, started_by, status, total_rows, rows_failed, note) VALUES ('${other}', '00000000-0000-4000-8000-00000000000b', 'someone', 'refused', 1, 1, '${MARKER}note');
    INSERT INTO import_rows (org_id, import_id, row_no, status, reason) VALUES ('${other}', '00000000-0000-4000-8000-00000000000b', 2, 'failed', '${MARKER}reason');
    -- An event that exists only in company B (its data carries the marker).
    INSERT INTO events (org_id, event_id, name, data) VALUES ('${other}', 'evt_b_1', 'order.created', '{"customer": "${MARKER}customer"}');
    -- A report that exists only in company B (its note and summary carry the marker).
    INSERT INTO sales_reports (org_id, report_id, requested_by, year, status, note, summary) VALUES ('${other}', '00000000-0000-4000-8000-0000000000bb', 'someone', 2026, 'failed', '${MARKER}note', '{"marker": "${MARKER}summary"}');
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

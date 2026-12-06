// Shared by the migrate and seed scripts, and by the tests (which run them on a
// local Postgres). Kept free of any driver, so it works with Neon and with PGlite.

export interface Db {
  /** Run SQL text that may hold several statements. */
  exec(sql: string): Promise<void>;
  /** Run one statement with $1, $2 values. */
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface MigrationFile {
  name: string;
  sql: string;
}

const MIGRATION_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

/**
 * Applies numbered SQL files in order, each exactly once. The names of the files
 * that ran are kept in the table schema_migrations, so running this twice does
 * nothing the second time. Each file and its record run in one transaction: a
 * failing file leaves nothing half-applied.
 */
export async function applyMigrations(db: Db, files: MigrationFile[]): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name        text PRIMARY KEY,
    applied_at  timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set((await db.query("SELECT name FROM schema_migrations")).rows.map((r) => String(r.name)));
  const ordered = [...files].sort((a, b) => a.name.localeCompare(b.name));
  const applied: string[] = [];
  for (const file of ordered) {
    if (!MIGRATION_NAME.test(file.name)) throw new Error(`Bad migration file name: ${file.name}`);
    if (done.has(file.name)) continue;
    await db.exec("BEGIN");
    try {
      await db.exec(file.sql);
      await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file.name]);
      await db.exec("COMMIT");
    } catch (error) {
      await db.exec("ROLLBACK");
      throw new Error(`Migration ${file.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    applied.push(file.name);
  }
  return applied;
}

// ---- Seeding a company with the demo data -----------------------------------------

export const DEMO_ORG = "org_demo";

// Each statement copies the demo company's rows to the target company ($1).
// Order matters: a table must be filled after the tables its foreign keys point at.
const SEED_STATEMENTS = [
  `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
   SELECT $1, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
   FROM staging.flat_sales WHERE org_id = '${DEMO_ORG}' ORDER BY row_id`,
  `INSERT INTO staging.sales_1nf SELECT $1, order_id, line_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
   FROM staging.sales_1nf WHERE org_id = '${DEMO_ORG}'`,
  `INSERT INTO staging.orders_2nf SELECT $1, order_id, order_date, customer_name, customer_email, customer_city
   FROM staging.orders_2nf WHERE org_id = '${DEMO_ORG}'`,
  `INSERT INTO staging.order_lines_2nf SELECT $1, order_id, line_no, product_name, category, unit_price, quantity
   FROM staging.order_lines_2nf WHERE org_id = '${DEMO_ORG}'`,
  `INSERT INTO categories SELECT $1, category_id, name FROM categories WHERE org_id = '${DEMO_ORG}'`,
  `INSERT INTO customers SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = '${DEMO_ORG}'`,
  `INSERT INTO products SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = '${DEMO_ORG}'`,
  `INSERT INTO orders SELECT $1, order_id, customer_id, ordered_at FROM orders WHERE org_id = '${DEMO_ORG}'`,
  `INSERT INTO order_items SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = '${DEMO_ORG}'`,
] as const;

/** Copies the demo company's sales data into another company, so a signed-in account has data to ask about. */
export async function seedCompany(db: Db, orgId: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) throw new Error("That does not look like a company id.");
  if (orgId === DEMO_ORG) throw new Error("Pick your own company id, not the demo company.");
  const existing = await db.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [orgId]);
  if (Number(existing.rows[0]?.n) > 0) throw new Error(`Company ${orgId} already has data. Nothing was changed.`);
  await db.exec("BEGIN");
  try {
    for (const statement of SEED_STATEMENTS) await db.query(statement, [orgId]);
    await db.exec("COMMIT");
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

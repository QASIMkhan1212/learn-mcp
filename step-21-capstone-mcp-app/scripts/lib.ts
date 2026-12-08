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

// ---- Seeding a company with demo stock -----------------------------------------------

const SUPPLIERS = [
  { name: "Karachi Wholesale Foods", email: "orders@kwf.example", lead: 3, terms: "Net 30" },
  { name: "Indus Packaging Co", email: "sales@indus-pack.example", lead: 7, terms: "Net 15" },
  { name: "Metro Cleaning Supplies", email: "hello@metro-clean.example", lead: 5, terms: "Net 45" },
] as const;

// sku, name, supplier index, unit cost, reorder point, reorder qty, opening stock
const PRODUCTS = [
  ["RICE-5", "Basmati Rice 5kg", 0, 9.5, 40, 120, 35],
  ["OIL-1", "Sunflower Oil 1L", 0, 2.8, 60, 200, 150],
  ["FLOUR-10", "Wheat Flour 10kg", 0, 7.2, 30, 80, 12],
  ["TEA-500", "Black Tea 500g", 0, 4.1, 25, 60, 70],
  ["BOX-S", "Shipping Box Small", 1, 0.45, 300, 1000, 280],
  ["BOX-L", "Shipping Box Large", 1, 0.95, 150, 500, 400],
  ["TAPE-48", "Packing Tape 48mm", 1, 1.1, 100, 300, 90],
  ["BAG-50", "Carrier Bags (50)", 1, 2.3, 80, 200, 260],
  ["SOAP-1", "Dish Soap 1L", 2, 1.9, 50, 150, 45],
  ["BLEACH-2", "Bleach 2L", 2, 2.2, 40, 100, 100],
  ["MOP-1", "Floor Mop", 2, 6.5, 10, 30, 8],
  ["GLOVE-100", "Nitrile Gloves (100)", 2, 8.9, 20, 50, 55],
] as const;

/** Gives a company demo stock: three suppliers, twelve products with an opening stock count, and the company's settings. */
export async function seedCompany(db: Db, orgId: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) throw new Error("That does not look like a company id.");
  const existing = await db.query("SELECT count(*)::int AS n FROM suppliers WHERE org_id = $1", [orgId]);
  if (Number(existing.rows[0]?.n) > 0) throw new Error(`Company ${orgId} already has data. Nothing was changed.`);
  await db.exec("BEGIN");
  try {
    const ids: number[] = [];
    for (const s of SUPPLIERS) {
      const r = await db.query("INSERT INTO suppliers (org_id, name, email, lead_time_days, payment_terms) VALUES ($1, $2, $3, $4, $5) RETURNING supplier_id", [orgId, s.name, s.email, s.lead, s.terms]);
      ids.push(Number(r.rows[0]?.supplier_id));
    }
    for (const [sku, name, sup, cost, point, qty, stock] of PRODUCTS) {
      const r = await db.query("INSERT INTO products (org_id, sku, name, supplier_id, unit_cost, reorder_point, reorder_qty) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING product_id", [orgId, sku, name, ids[sup], cost, point, qty]);
      await db.query("INSERT INTO stock_movements (org_id, product_id, quantity_change, reason, note, created_by) VALUES ($1, $2, $3, 'count', 'Opening stock count', 'seed')", [orgId, r.rows[0]?.product_id, stock]);
    }
    await db.query("INSERT INTO company_settings (org_id, currency, approval_limit) VALUES ($1, 'USD', 500) ON CONFLICT DO NOTHING", [orgId]);
    await db.exec("COMMIT");
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

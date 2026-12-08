// A stand-in for Neon, so the Worker tests need no real database. It records every
// query the tools run, so tests can check WHICH company each query was scoped to.
// (SQL correctness is tested separately, on a real Postgres, in test/sql.)
import type { Row } from "../../src/db";

export interface RecordedCall {
  text: string;
  params: readonly unknown[];
  /** Which database the connection pointed at: "shared" or "enterprise". */
  database: string;
  /** The company the transaction had set (from set_config), if any. */
  org: string | null;
}

/** One stand-in connection. Remembers the company set for the current transaction. */
export interface Session {
  database: string;
  org: string | null;
}

/** Tier answers and saved settings the tests can control. */
export const tiers = new Map<string, { tier: "shared" | "enterprise"; db_binding: string | null }>();
export const savedSettings = new Map<string, { currency: string; approval_limit: number }>();
/** Miniflare gives each Hyperdrive binding its own host name, so compare with the binding's own string. */
export const databaseOf = (connectionString: string, enterpriseString: string) => (connectionString === enterpriseString ? "enterprise" : "shared");

/** Business queries only (what the tools ran inside the transaction). */
export const calls: RecordedCall[] = [];
/** Everything, in order, including BEGIN, set_config and COMMIT. */
export const wire: RecordedCall[] = [];
/** Tier lookups made by the tenant router (the registry), kept apart from the tools' own queries. */
export const registry: RecordedCall[] = [];
export let failNext = false;
export const setFailNext = (value: boolean) => {
  failNext = value;
};

/** Billing. Companies not listed are on the `team` plan, so most tests run unchanged; a test sets one to free or pro. */
export const PLAN_ROWS = { free: { plan: "free", monthly_calls: 200, background: false }, pro: { plan: "pro", monthly_calls: 5000, background: true }, team: { plan: "team", monthly_calls: 50000, background: true } } as const;
export const billingStub: { plans: Map<string, keyof typeof PLAN_ROWS | "none">; status: string; failPlan: boolean } = { plans: new Map(), status: "active", failPlan: false };

/**
 * What the inventory queries find. Tests change these to pretend a state: a product whose note carries an injection, a
 * purchase order in another status or of another size, a different stock level.
 */
export const inventoryStub = {
  /** The text stored in notes and names: the injection test puts hostile text here. */
  productNote: "Reorder monthly.",
  supplierNote: "Pays on time.",
  productName: "Rice 5kg",
  /** The stock level the movement check sees. */
  stockLevel: 3,
  /** The one purchase order the tools can find, and its approval limit. */
  po: { status: "submitted", total: 100, created_by: "someone", note: "Please deliver Monday." } as { status: string; total: number; created_by: string; note: string },
  approvalLimit: 500,
};
export const resetInventoryStub = () => {
  inventoryStub.productNote = "Reorder monthly.";
  inventoryStub.supplierNote = "Pays on time.";
  inventoryStub.productName = "Rice 5kg";
  inventoryStub.stockLevel = 3;
  inventoryStub.po = { status: "submitted", total: 100, created_by: "someone", note: "Please deliver Monday." };
  inventoryStub.approvalLimit = 500;
};

const product = (id: number): Row => ({ product_id: id, sku: id === 1 ? "RICE-5" : id === 2 ? "TEA-1" : "OIL-2", name: id === 1 ? inventoryStub.productName : id === 2 ? "Tea 1kg" : "Oil 2L", supplier_id: id === 3 ? 2 : 1, supplier: id === 3 ? "Gulf Oils" : "Karachi Grains", unit_cost: 10 * id, reorder_point: 10, reorder_qty: 40, active: true, on_hand: id === 1 ? 3 : 25, on_order: 0 });

function answer(text: string, params: readonly unknown[], session: Session): Row[] {
  if (text.includes("FROM plans p LEFT JOIN company_billing")) {
    if (billingStub.failPlan) throw Object.assign(new Error("plans unavailable"), { code: "08006" });
    const chosen = billingStub.plans.get(session.org ?? "") ?? "team";
    return [{ ...PLAN_ROWS[chosen === "none" ? "free" : chosen], status: chosen === "none" ? "none" : billingStub.status }];
  }
  if (text.includes("INSERT INTO billing_refs")) return [];
  if (text.includes("FROM tenants")) {
    const row = session.org ? tiers.get(session.org) : undefined;
    return row ? [row] : [];
  }
  // ---- settings
  if (text.includes("SELECT approval_limit::float8 AS l FROM company_settings")) return [{ l: inventoryStub.approvalLimit }];
  if (text.includes("INSERT INTO company_settings")) {
    savedSettings.set(session.org ?? "", { currency: String(params[0]), approval_limit: Number(params[1]) });
    return [];
  }
  if (text.includes("FROM company_settings")) {
    const row = session.org ? savedSettings.get(session.org) : undefined;
    return row ? [row] : [];
  }
  // ---- reading products, suppliers and orders
  if (text.includes("on_hand + s.on_order <= s.reorder_point")) return [{ ...product(1), suggested_qty: 40 }].map((r) => r);
  if (text.includes("SELECT s.on_hand, s.reorder_point, s.unit_cost FROM")) return [product(1), product(2)];
  if (text.includes("s.product_id > $1")) return [product(1), product(2), product(3)].slice(0, Number(params[4]));
  if (text.includes("WHERE s.product_id = $1")) return Number(params[0]) <= 3 ? [product(Number(params[0]))] : [];
  if (text.includes("SELECT note FROM products WHERE product_id")) return [{ note: inventoryStub.productNote }];
  if (text.includes("FROM stock_movements WHERE product_id = $1 ORDER BY movement_id DESC")) return [{ movement_id: 1, quantity_change: 3, reason: "count", note: "Opening stock count", created_at: "2026-12-01 09:00:00+00" }];
  if (text.includes("FROM suppliers su ORDER BY su.name")) return [{ supplier_id: 1, name: "Karachi Grains", email: "orders@kg.example", lead_time_days: 3, payment_terms: "Net 30", note: inventoryStub.supplierNote, products: 2, open_orders: 1 }];
  if (text.includes("WHERE o.po_id < $1")) return [{ po_id: 7, supplier: "Karachi Grains", status: inventoryStub.po.status, created: "2026-12-02", total: inventoryStub.po.total, lines: 1 }];
  if (text.includes("FROM purchase_orders o JOIN suppliers su") && text.includes("WHERE o.po_id = $1")) {
    return Number(params[0]) === 7 ? [{ po_id: 7, supplier_id: 1, supplier: "Karachi Grains", supplier_email: "orders@kg.example", status: inventoryStub.po.status, note: inventoryStub.po.note, created_by: inventoryStub.po.created_by, approved_by: null, created_at: "2026-12-02 09:00:00+00", total: inventoryStub.po.total }] : [];
  }
  if (text.includes("FROM purchase_order_lines l JOIN products p")) return [{ line_no: 1, product_id: 1, sku: "RICE-5", name: inventoryStub.productName, quantity: 10, unit_cost: 10, line_total: 100 }];
  if (text.includes("FOR UPDATE OF o")) return Number(params[0]) === 7 ? [{ status: inventoryStub.po.status, created_by: inventoryStub.po.created_by, total: inventoryStub.po.total }] : [];
  if (text.includes("SELECT product_id, quantity FROM purchase_order_lines WHERE po_id")) return [{ product_id: 1, quantity: 10 }];
  if (text.includes("SELECT o.status, count(*)::int AS n")) return [{ status: "submitted", n: 1, total: 100 }];
  if (text.includes("FROM stock_movements m WHERE m.created_at")) return [];
  // ---- the draft is described with names and today's costs
  if (text.includes("SELECT name FROM suppliers WHERE supplier_id")) return [{ name: "Karachi Grains" }];
  if (text.includes("SELECT product_id, sku, name, unit_cost::float8 AS unit_cost FROM products")) return [1, 2].map((id) => ({ product_id: id, sku: String(product(id).sku), name: String(product(id).name), unit_cost: 10 * id }));
  // ---- writing
  if (text.includes("SELECT 1 FROM suppliers WHERE supplier_id")) return Number(params[0]) <= 2 ? [{ x: 1 }] : [];
  if (text.startsWith("SELECT product_id, supplier_id, unit_cost::float8 AS unit_cost, active FROM products")) return (params[0] as number[]).filter((id) => id <= 3).map((id) => ({ product_id: id, supplier_id: id === 3 ? 2 : 1, unit_cost: 10 * id, active: true }));
  if (text.includes("INSERT INTO purchase_orders")) return [{ po_id: 8 }];
  if (text.includes("INSERT INTO suppliers")) return [{ supplier_id: 5 }];
  if (text.includes("INSERT INTO products")) return [{ product_id: 20 }];
  if (text.includes("SELECT sku FROM products WHERE product_id = $1 AND active")) return Number(params[0]) <= 3 ? [{ sku: String(product(Number(params[0])).sku) }] : [];
  if (text.includes("sum(quantity_change), 0)::int AS n FROM stock_movements")) return [{ n: inventoryStub.stockLevel }];
  return [];
}

const CONTROL = /^(BEGIN|COMMIT|ROLLBACK)|set_config/;

export const stubSql = async (text: string, params: readonly unknown[] = [], session: Session = { database: "shared", org: null }): Promise<Row[]> => {
  if (text.includes("set_config('app.tenant_id'")) session.org = String(params[0]);
  const record = { text, params, database: session.database, org: session.org };
  wire.push(record);
  if (CONTROL.test(text)) {
    if (/^(COMMIT|ROLLBACK)/.test(text)) session.org = null; // transaction-local, like the real thing
    return [];
  }
  if (text.includes("FROM tenants")) {
    registry.push(record);
    return answer(text, params, session);
  }
  calls.push(record);
  if (failNext) {
    failNext = false;
    throw Object.assign(new Error("connection to ep-secret-host.neon.tech refused (password=hunter2)"), { code: "08006" });
  }
  return answer(text, params, session);
};

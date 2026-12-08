// Stockroom Inventory's data layer. Every function takes the `sql` that forTenant hands out, so each one runs inside ONE
// company's transaction with row-level security on: none of them takes (or could use) a company id. Money columns are
// cast to float8 for JSON; the database stores them as numeric.
import type { Row, Sql } from "./db";

export const STATUSES = ["submitted", "approved", "received", "cancelled"] as const;
export type PoStatus = (typeof STATUSES)[number];
export const REASONS = ["receipt", "sale", "adjustment", "count", "return"] as const;
export type Reason = (typeof REASONS)[number];

type Result<T> = ({ ok: true } & T) | { ok: false; message: string };
const num = (v: unknown) => Number(v);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Stock level = the sum of a product's movements. It is never stored, so it cannot disagree with them. */
const ON_HAND = `coalesce((SELECT sum(m.quantity_change) FROM stock_movements m WHERE m.org_id = p.org_id AND m.product_id = p.product_id), 0)::int`;
/** Units already on open purchase orders (submitted or approved), so a reorder is not suggested twice. */
const ON_ORDER = `coalesce((SELECT sum(l.quantity) FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id WHERE l.org_id = p.org_id AND l.product_id = p.product_id AND o.status IN ('submitted', 'approved')), 0)::int`;
const PRODUCT_VIEW = `SELECT p.product_id, p.sku, p.name, p.supplier_id, su.name AS supplier, p.unit_cost::float8 AS unit_cost, p.reorder_point, p.reorder_qty, p.active, ${ON_HAND} AS on_hand, ${ON_ORDER} AS on_order
  FROM products p JOIN suppliers su ON su.org_id = p.org_id AND su.supplier_id = p.supplier_id`;

export type StockStatus = "out" | "low" | "ok";
export const stockStatus = (onHand: number, reorderPoint: number): StockStatus => (onHand <= 0 ? "out" : onHand <= reorderPoint ? "low" : "ok");
const withStatus = (r: Row) => ({ sku: String(r.sku), name: String(r.name), supplier: String(r.supplier), active: Boolean(r.active), product_id: num(r.product_id), supplier_id: num(r.supplier_id), unit_cost: num(r.unit_cost), reorder_point: num(r.reorder_point), reorder_qty: num(r.reorder_qty), on_hand: num(r.on_hand), on_order: num(r.on_order), status: stockStatus(num(r.on_hand), num(r.reorder_point)) });

export interface ProductFilter { q?: string | undefined; supplier_id?: number | undefined; low_stock_only?: boolean | undefined; limit: number; cursor?: string | undefined }

export async function listProducts(sql: Sql, f: ProductFilter) {
  const after = f.cursor ? Number(f.cursor) : 0;
  const rows = await sql(
    `SELECT * FROM (${PRODUCT_VIEW}) s
      WHERE s.product_id > $1 AND s.active
        AND ($2::text IS NULL OR s.name ILIKE '%' || $2 || '%' OR s.sku ILIKE '%' || $2 || '%')
        AND ($3::int IS NULL OR s.supplier_id = $3)
        AND (NOT $4::boolean OR s.on_hand <= s.reorder_point)
      ORDER BY s.product_id LIMIT $5`,
    [after, f.q ? f.q.replace(/[%_\\]/g, "") : null, f.supplier_id ?? null, f.low_stock_only ?? false, f.limit + 1],
  );
  const page = rows.slice(0, f.limit).map(withStatus);
  return { products: page, nextCursor: rows.length > f.limit ? String(page[page.length - 1]?.product_id) : null };
}

export async function getProduct(sql: Sql, productId: number) {
  const rows = await sql(`SELECT * FROM (${PRODUCT_VIEW}) s WHERE s.product_id = $1`, [productId]);
  if (!rows[0]) return null;
  const note = await sql("SELECT note FROM products WHERE product_id = $1", [productId]);
  const movements = await sql(
    "SELECT movement_id::int AS movement_id, quantity_change, reason, note, created_at::text AS created_at FROM stock_movements WHERE product_id = $1 ORDER BY movement_id DESC LIMIT 10",
    [productId],
  );
  return { product: { ...withStatus(rows[0]), note: String(note[0]?.note ?? "") }, movements: movements.map((m) => ({ ...m, quantity_change: num(m.quantity_change) })) };
}

export async function listSuppliers(sql: Sql) {
  const rows = await sql(
    `SELECT su.supplier_id, su.name, su.email, su.lead_time_days, su.payment_terms, su.note,
            (SELECT count(*)::int FROM products p WHERE p.org_id = su.org_id AND p.supplier_id = su.supplier_id AND p.active) AS products,
            (SELECT count(*)::int FROM purchase_orders o WHERE o.org_id = su.org_id AND o.supplier_id = su.supplier_id AND o.status IN ('submitted', 'approved')) AS open_orders
       FROM suppliers su ORDER BY su.name LIMIT 100`,
  );
  return rows.map((r) => ({ name: String(r.name), email: String(r.email), payment_terms: String(r.payment_terms), note: String(r.note), supplier_id: num(r.supplier_id), lead_time_days: num(r.lead_time_days), products: num(r.products), open_orders: num(r.open_orders) }));
}

const PO_TOTAL = `coalesce((SELECT sum(l.quantity * l.unit_cost) FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id), 0)::float8`;

export async function listPurchaseOrders(sql: Sql, f: { status?: PoStatus | undefined; supplier_id?: number | undefined; limit: number; cursor?: string | undefined }) {
  const before = f.cursor ? Number(f.cursor) : 2_147_483_647;
  const rows = await sql(
    `SELECT o.po_id, su.name AS supplier, o.status, o.created_at::date::text AS created, ${PO_TOTAL} AS total,
            (SELECT count(*)::int FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS lines
       FROM purchase_orders o JOIN suppliers su ON su.org_id = o.org_id AND su.supplier_id = o.supplier_id
      WHERE o.po_id < $1 AND ($2::text IS NULL OR o.status = $2) AND ($3::int IS NULL OR o.supplier_id = $3)
      ORDER BY o.po_id DESC LIMIT $4`,
    [before, f.status ?? null, f.supplier_id ?? null, f.limit + 1],
  );
  const page = rows.slice(0, f.limit).map((r) => ({ supplier: String(r.supplier), status: String(r.status), created: String(r.created), po_id: num(r.po_id), total: round2(num(r.total)), lines: num(r.lines) }));
  return { orders: page, nextCursor: rows.length > f.limit ? String(page[page.length - 1]?.po_id) : null };
}

export async function getPurchaseOrder(sql: Sql, poId: number) {
  const head = await sql(
    `SELECT o.po_id, o.supplier_id, su.name AS supplier, su.email AS supplier_email, o.status, o.note, o.created_by, o.approved_by, o.created_at::text AS created_at, ${PO_TOTAL} AS total
       FROM purchase_orders o JOIN suppliers su ON su.org_id = o.org_id AND su.supplier_id = o.supplier_id WHERE o.po_id = $1`,
    [poId],
  );
  if (!head[0]) return null;
  const lines = await sql(
    `SELECT l.line_no, l.product_id, p.sku, p.name, l.quantity, l.unit_cost::float8 AS unit_cost, (l.quantity * l.unit_cost)::float8 AS line_total
       FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id WHERE l.po_id = $1 ORDER BY l.line_no`,
    [poId],
  );
  const h = head[0];
  return {
    order: { supplier: String(h.supplier), supplier_email: String(h.supplier_email), status: String(h.status), note: String(h.note), created_by: String(h.created_by), created_at: String(h.created_at), po_id: num(h.po_id), supplier_id: num(h.supplier_id), total: round2(num(h.total)), approved_by: h.approved_by === null ? null : String(h.approved_by) },
    lines: lines.map((l) => ({ sku: String(l.sku), name: String(l.name), line_no: num(l.line_no), product_id: num(l.product_id), quantity: num(l.quantity), unit_cost: num(l.unit_cost), line_total: round2(num(l.line_total)) })),
  };
}

/** Products at or below their reorder point once open orders are counted, with the quantity to order. */
export async function reorderSuggestions(sql: Sql) {
  const rows = await sql(`SELECT * FROM (${PRODUCT_VIEW}) s WHERE s.active AND s.on_hand + s.on_order <= s.reorder_point ORDER BY s.supplier, s.sku LIMIT 100`);
  return rows.map((r) => ({ ...withStatus(r), suggested_qty: num(r.reorder_qty) }));
}

export async function dashboard(sql: Sql, days: number) {
  const stock = await sql(`SELECT s.on_hand, s.reorder_point, s.unit_cost FROM (${PRODUCT_VIEW}) s WHERE s.active`);
  let value = 0, low = 0, out = 0;
  for (const r of stock) {
    const h = num(r.on_hand);
    value += Math.max(0, h) * num(r.unit_cost);
    const st = stockStatus(h, num(r.reorder_point));
    if (st === "out") out++; else if (st === "low") low++;
  }
  const po = await sql(`SELECT o.status, count(*)::int AS n, coalesce(sum(${PO_TOTAL}), 0)::float8 AS total FROM purchase_orders o GROUP BY o.status`);
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, { count: 0, total: 0 }])) as Record<PoStatus, { count: number; total: number }>;
  for (const r of po) if ((STATUSES as readonly string[]).includes(String(r.status))) byStatus[r.status as PoStatus] = { count: num(r.n), total: round2(num(r.total)) };
  const flow = await sql(
    `SELECT m.created_at::date::text AS day, coalesce(sum(m.quantity_change) FILTER (WHERE m.quantity_change > 0 AND m.reason <> 'count'), 0)::int AS inbound,
            coalesce(-sum(m.quantity_change) FILTER (WHERE m.quantity_change < 0 AND m.reason <> 'count'), 0)::int AS outbound
       FROM stock_movements m WHERE m.created_at >= now() - make_interval(days => $1) GROUP BY 1 ORDER BY 1`,
    [days],
  );
  const attention = (await reorderSuggestions(sql)).slice(0, 8).map((r) => ({ product_id: r.product_id, sku: String(r.sku), name: String(r.name), on_hand: r.on_hand, on_order: r.on_order, reorder_point: r.reorder_point, status: r.status }));
  const open = byStatus.submitted.count + byStatus.approved.count;
  return {
    days,
    kpis: { stock_value: round2(value), products: stock.length, low_stock: low, out_of_stock: out, open_orders: open, open_order_value: round2(byStatus.submitted.total + byStatus.approved.total) },
    orders_by_status: STATUSES.map((s) => ({ status: s, ...byStatus[s] })),
    flow: flow.map((f) => ({ day: String(f.day), inbound: num(f.inbound), outbound: num(f.outbound) })),
    attention,
  };
}

// ---- writes ---------------------------------------------------------------------------------------------------------

const TENANT = "current_setting('app.tenant_id', true)";
const isUnique = (e: unknown) => typeof e === "object" && e !== null && (e as { code?: string }).code === "23505";

export async function addSupplier(sql: Sql, s: { name: string; email: string; lead_time_days: number; payment_terms: string; note: string }) {
  const r = await sql(`INSERT INTO suppliers (org_id, name, email, lead_time_days, payment_terms, note) VALUES (${TENANT}, $1, $2, $3, $4, $5) RETURNING supplier_id`, [s.name, s.email, s.lead_time_days, s.payment_terms, s.note]);
  return num(r[0]?.supplier_id);
}

export async function addProduct(sql: Sql, p: { sku: string; name: string; supplier_id: number; unit_cost: number; reorder_point: number; reorder_qty: number; note: string }): Promise<Result<{ product_id: number }>> {
  if (!(await sql("SELECT 1 FROM suppliers WHERE supplier_id = $1", [p.supplier_id])).length) return { ok: false, message: `No supplier ${p.supplier_id} in this company. Use list_suppliers to see the ids.` };
  try {
    const r = await sql(`INSERT INTO products (org_id, sku, name, supplier_id, unit_cost, reorder_point, reorder_qty, note) VALUES (${TENANT}, $1, $2, $3, $4, $5, $6, $7) RETURNING product_id`, [p.sku, p.name, p.supplier_id, p.unit_cost, p.reorder_point, p.reorder_qty, p.note]);
    return { ok: true, product_id: num(r[0]?.product_id) };
  } catch (e) {
    if (isUnique(e)) return { ok: false, message: `A product with the SKU ${p.sku} already exists in this company.` };
    throw e;
  }
}

const SIGN: Record<Reason, "+" | "-" | "any"> = { receipt: "+", return: "+", sale: "-", adjustment: "any", count: "any" };

/** Adds one stock movement. Stock may never go below zero: the product row is locked while the level is checked. */
export async function recordMovement(sql: Sql, m: { product_id: number; quantity_change: number; reason: Reason; note: string; user: string }): Promise<Result<{ on_hand: number; sku: string }>> {
  const sign = SIGN[m.reason];
  if ((sign === "+" && m.quantity_change < 0) || (sign === "-" && m.quantity_change > 0)) return { ok: false, message: `A ${m.reason} must be ${sign === "+" ? "a positive" : "a negative"} quantity. Nothing was recorded.` };
  // The connector may not lock product rows (it holds no UPDATE on products), so concurrent movements for one product are
  // serialized with a transaction-scoped advisory lock instead, keyed by company and product. Released at COMMIT or ROLLBACK.
  await sql("SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id', true) || ':' || $1::text, 0))", [m.product_id]);
  const p = await sql("SELECT sku FROM products WHERE product_id = $1 AND active", [m.product_id]);
  if (!p[0]) return { ok: false, message: `No active product ${m.product_id} in this company. Use list_products to find it.` };
  const level = num((await sql("SELECT coalesce(sum(quantity_change), 0)::int AS n FROM stock_movements WHERE product_id = $1", [m.product_id]))[0]?.n);
  if (level + m.quantity_change < 0) return { ok: false, message: `Only ${level} in stock, so a change of ${m.quantity_change} would go below zero. Nothing was recorded.` };
  await sql(`INSERT INTO stock_movements (org_id, product_id, quantity_change, reason, note, created_by) VALUES (${TENANT}, $1, $2, $3, $4, $5)`, [m.product_id, m.quantity_change, m.reason, m.note, m.user]);
  return { ok: true, on_hand: level + m.quantity_change, sku: String(p[0].sku) };
}

export interface PoLine { product_id: number; quantity: number }

/** Creates a submitted purchase order. Every product must be active and belong to the supplier; costs are today's unit costs. */
export async function createPurchaseOrder(sql: Sql, o: { supplier_id: number; note: string; lines: PoLine[]; user: string }): Promise<Result<{ po_id: number; total: number; lines: number }>> {
  if (!o.lines.length) return { ok: false, message: "A purchase order needs at least one line." };
  const merged = new Map<number, number>();
  for (const l of o.lines) merged.set(l.product_id, (merged.get(l.product_id) ?? 0) + l.quantity);
  if ([...merged.values()].some((q) => q > 100_000)) return { ok: false, message: "A line is limited to 100000 units. Nothing was created." };
  if (!(await sql("SELECT 1 FROM suppliers WHERE supplier_id = $1", [o.supplier_id])).length) return { ok: false, message: `No supplier ${o.supplier_id} in this company. Use list_suppliers to see the ids.` };
  const ids = [...merged.keys()];
  const products = await sql("SELECT product_id, supplier_id, unit_cost::float8 AS unit_cost, active FROM products WHERE product_id = ANY($1::int[])", [ids]);
  const byId = new Map(products.map((p) => [num(p.product_id), p]));
  for (const id of ids) {
    const p = byId.get(id);
    if (!p || !p.active) return { ok: false, message: `No active product ${id} in this company. Nothing was created.` };
    if (num(p.supplier_id) !== o.supplier_id) return { ok: false, message: `Product ${id} is not bought from supplier ${o.supplier_id}. One purchase order covers one supplier. Nothing was created.` };
  }
  const head = await sql(`INSERT INTO purchase_orders (org_id, supplier_id, status, created_by, note) VALUES (${TENANT}, $1, 'submitted', $2, $3) RETURNING po_id`, [o.supplier_id, o.user, o.note]);
  const poId = num(head[0]?.po_id);
  let n = 0, total = 0;
  for (const [productId, quantity] of merged) {
    const cost = num(byId.get(productId)?.unit_cost);
    n++;
    total += cost * quantity;
    await sql(`INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES (${TENANT}, $1, $2, $3, $4, $5)`, [poId, n, productId, quantity, cost]);
  }
  return { ok: true, po_id: poId, total: round2(total), lines: n };
}

const lockPo = async (sql: Sql, poId: number) => (await sql(`SELECT o.status, o.created_by, ${PO_TOTAL} AS total FROM purchase_orders o WHERE o.po_id = $1 FOR UPDATE OF o`, [poId]))[0];

/** submitted -> approved. Above the company's approval limit only a manager may approve (the caller says which it is). */
export async function approvePurchaseOrder(sql: Sql, a: { po_id: number; user: string; manager: boolean }): Promise<Result<{ total: number }>> {
  const po = await lockPo(sql, a.po_id);
  if (!po) return { ok: false, message: `No purchase order ${a.po_id} in this company.` };
  if (po.status !== "submitted") return { ok: false, message: `Purchase order ${a.po_id} is ${po.status}; only a submitted order can be approved. Nothing was changed.` };
  const limit = num((await sql("SELECT approval_limit::float8 AS l FROM company_settings"))[0]?.l ?? 0);
  const total = round2(num(po.total));
  if (total > limit && !a.manager) return { ok: false, message: `403 Forbidden: this order totals ${total}, above the company's approval limit of ${limit}, so only a manager can approve it. Ask a manager of your company.` };
  await sql("UPDATE purchase_orders SET status = 'approved', approved_by = $2 WHERE po_id = $1", [a.po_id, a.user]);
  return { ok: true, total };
}

export async function cancelPurchaseOrder(sql: Sql, poId: number): Promise<Result<object>> {
  const po = await lockPo(sql, poId);
  if (!po) return { ok: false, message: `No purchase order ${poId} in this company.` };
  if (po.status !== "submitted" && po.status !== "approved") return { ok: false, message: `Purchase order ${poId} is ${po.status}; only a submitted or approved order can be cancelled. Nothing was changed.` };
  await sql("UPDATE purchase_orders SET status = 'cancelled' WHERE po_id = $1", [poId]);
  return { ok: true };
}

/** approved -> received, and one receipt movement per line, in the same transaction. */
export async function receivePurchaseOrder(sql: Sql, r: { po_id: number; user: string }): Promise<Result<{ lines: number; units: number }>> {
  const po = await lockPo(sql, r.po_id);
  if (!po) return { ok: false, message: `No purchase order ${r.po_id} in this company.` };
  if (po.status !== "approved") return { ok: false, message: `Purchase order ${r.po_id} is ${po.status}; only an approved order can be received. Nothing was changed.` };
  const lines = await sql("SELECT product_id, quantity FROM purchase_order_lines WHERE po_id = $1 ORDER BY line_no", [r.po_id]);
  let units = 0;
  for (const l of lines) {
    units += num(l.quantity);
    await sql(`INSERT INTO stock_movements (org_id, product_id, quantity_change, reason, note, created_by) VALUES (${TENANT}, $1, $2, 'receipt', $3, $4)`, [l.product_id, l.quantity, `Received PO #${r.po_id}`, r.user]);
  }
  await sql("UPDATE purchase_orders SET status = 'received' WHERE po_id = $1", [r.po_id]);
  return { ok: true, lines: lines.length, units };
}

export interface Settings { currency: string; approval_limit: number }
export const DEFAULT_SETTINGS: Settings = { currency: "USD", approval_limit: 0 };

export async function getSettings(sql: Sql): Promise<Settings> {
  const r = await sql("SELECT currency, approval_limit::float8 AS approval_limit FROM company_settings");
  return r[0] ? { currency: String(r[0].currency), approval_limit: num(r[0].approval_limit) } : DEFAULT_SETTINGS;
}

export async function saveSettings(sql: Sql, change: Partial<Settings>): Promise<Settings> {
  const now = await getSettings(sql);
  const next = { currency: change.currency ?? now.currency, approval_limit: change.approval_limit ?? now.approval_limit };
  await sql(
    `INSERT INTO company_settings (org_id, currency, approval_limit) VALUES (${TENANT}, $1, $2)
     ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency, approval_limit = EXCLUDED.approval_limit, updated_at = now()`,
    [next.currency, next.approval_limit],
  );
  return next;
}

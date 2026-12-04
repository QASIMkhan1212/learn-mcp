// The business operations behind the order tools. Each takes `sql` from forTenant, so it
// always runs inside one transaction for one company. Notice what is NOT here: no company
// id in any WHERE clause. Row-level security supplies it (db/migrations/0005), so a query
// that forgets a filter still cannot see another company's rows.
import type { Row, Sql } from "./db";

/** Said for a missing row AND for a row of another company, word for word (book lesson 19.10). */
export const notFound = (what: string, id: number | string) => `${what} ${id} was not found.`;

// ---- list_orders: filters + keyset pagination ---------------------------------------

export interface ListOrdersInput {
  customer_id?: number | undefined;
  product_id?: number | undefined;
  from?: string | undefined;
  to?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

interface Cursor {
  d: string; // ordered_at of the last row on the previous page
  id: number; // its order_id
}

const encodeCursor = (c: Cursor) => btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function decodeCursor(cursor: string): Cursor | null {
  try {
    const parsed: unknown = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof parsed !== "object" || parsed === null) return null;
    const { d, id } = parsed as Record<string, unknown>;
    if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isInteger(id)) return null;
    return { d, id: id as number };
  } catch {
    return null;
  }
}

export type ListOrdersResult =
  | { ok: true; orders: Row[]; nextCursor: string | null }
  | { ok: false; message: string };

/**
 * Newest orders first. Keyset pagination (WHERE (date, id) < the last row seen) stays fast
 * and stable on thousands of rows, unlike OFFSET, which rescans and skips rows when data
 * changes between pages. A tampered cursor can only move the page window inside the
 * caller's own rows: row-level security still decides what exists.
 */
export async function listOrders(sql: Sql, input: ListOrdersInput): Promise<ListOrdersResult> {
  let after: Cursor | null = null;
  if (input.cursor) {
    after = decodeCursor(input.cursor);
    if (!after) return { ok: false, message: "That cursor is not valid. Call list_orders again without a cursor to start from the newest order." };
  }
  const rows = await sql(
    `SELECT o.order_id, o.ordered_at::text AS ordered_at, o.customer_id, c.name AS customer, c.city,
            count(*)::int AS lines, sum(i.quantity)::int AS units,
            round(sum(i.quantity * i.unit_price), 2)::float8 AS total
       FROM orders o
       JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE ($1::int  IS NULL OR o.customer_id = $1)
        AND ($2::int  IS NULL OR EXISTS (SELECT 1 FROM order_items p WHERE p.org_id = o.org_id AND p.order_id = o.order_id AND p.product_id = $2))
        AND ($3::date IS NULL OR o.ordered_at >= $3)
        AND ($4::date IS NULL OR o.ordered_at <= $4)
        AND ($5::date IS NULL OR (o.ordered_at, o.order_id) < ($5::date, $6::int))
      GROUP BY o.order_id, o.ordered_at, o.customer_id, c.name, c.city
      ORDER BY o.ordered_at DESC, o.order_id DESC
      LIMIT $7`,
    [input.customer_id ?? null, input.product_id ?? null, input.from ?? null, input.to ?? null, after?.d ?? null, after?.id ?? null, input.limit + 1],
  );
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  const nextCursor = rows.length > input.limit && last ? encodeCursor({ d: String(last.ordered_at), id: Number(last.order_id) }) : null;
  return { ok: true, orders: page, nextCursor };
}

// ---- get_sales_summary ---------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// What each grouping selects. The text is fixed here, never built from tool input.
const SUMMARY_SQL: Record<SummaryGroup, { select: string; group: string; order: string }> = {
  month: { select: `NULL::int AS id, to_char(o.ordered_at, 'YYYY-MM') AS label`, group: `to_char(o.ordered_at, 'YYYY-MM')`, order: `label DESC` },
  product: { select: `p.product_id AS id, p.name AS label`, group: `p.product_id, p.name`, order: `revenue DESC, label` },
  customer: { select: `c.customer_id AS id, c.name AS label`, group: `c.customer_id, c.name`, order: `revenue DESC, label` },
};

export interface SummaryInput {
  group_by: SummaryGroup;
  from?: string | undefined;
  to?: string | undefined;
  limit: number;
}

/** Totals for the chosen grouping, already summed in the database so the answer stays small. */
export async function salesSummary(sql: Sql, input: SummaryInput): Promise<Row[]> {
  const g = SUMMARY_SQL[input.group_by];
  return sql(
    `SELECT ${g.select},
            count(DISTINCT o.order_id)::int AS orders,
            sum(i.quantity)::int AS units,
            round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
       FROM orders o
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
       JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE ($1::date IS NULL OR o.ordered_at >= $1) AND ($2::date IS NULL OR o.ordered_at <= $2)
      GROUP BY ${g.group}
      ORDER BY ${g.order}
      LIMIT $3`,
    [input.from ?? null, input.to ?? null, input.limit],
  );
}

// ---- get_order -----------------------------------------------------------------------

export type GetOrderResult = { ok: true; order: Row; lines: Row[] } | { ok: false; message: string };

export async function getOrder(sql: Sql, orderId: number): Promise<GetOrderResult> {
  const header = await sql(
    `SELECT o.order_id, o.ordered_at::text AS ordered_at, o.customer_id, c.name AS customer, c.city
       FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.order_id = $1`,
    [orderId],
  );
  const order = header[0];
  if (!order) return { ok: false, message: notFound("Order", orderId) };
  const lines = await sql(
    `SELECT i.line_no, i.product_id, p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
            round(i.quantity * i.unit_price, 2)::float8 AS line_total
       FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.order_id = $1 ORDER BY i.line_no`,
    [orderId],
  );
  return { ok: true, order, lines };
}

// ---- create_order --------------------------------------------------------------------

export interface CreateOrderInput {
  customer_id: number;
  order_date?: string | undefined;
  items: { product_id: number; quantity: number }[];
}

export type CreateOrderResult = { ok: true; order: Row; lines: Row[] } | { ok: false; message: string };

/**
 * Inserts the order and all its lines in the caller's transaction: if any step fails the
 * whole transaction rolls back, so there is never an order without lines. Prices are NOT
 * taken from the caller: each line copies products.list_price as it is right now into
 * order_items.unit_price (the step 5 design), so later price changes never rewrite history.
 */
export async function createOrder(sql: Sql, input: CreateOrderInput, today: string): Promise<CreateOrderResult> {
  const date = input.order_date ?? today;
  if (date > today) return { ok: false, message: `order_date ${date} is in the future. Use today (${today}) or an earlier date.` };

  const ids = input.items.map((item) => item.product_id);
  if (new Set(ids).size !== ids.length) {
    return { ok: false, message: "The same product appears on more than one line. Combine them into one line with the total quantity." };
  }

  const customer = await sql("SELECT customer_id FROM customers WHERE customer_id = $1", [input.customer_id]);
  if (!customer[0]) return { ok: false, message: `${notFound("Customer", input.customer_id)} Find customer ids with get_sales_summary (group_by customer).` };

  const products = await sql("SELECT product_id FROM products WHERE product_id = ANY($1::int[])", [ids]);
  const known = new Set(products.map((p) => Number(p.product_id)));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) {
    return { ok: false, message: `${missing.map((id) => notFound("Product", id)).join(" ")} Find product ids with get_sales_summary (group_by product).` };
  }

  // Order numbers count up per company. Two orders created at the same moment would pick the
  // same number, so take a lock that lasts until this transaction ends, one lock per company.
  await sql("SELECT pg_advisory_xact_lock(hashtext('orders:' || current_setting('app.tenant_id', true)))");
  const created = await sql(
    `INSERT INTO orders (org_id, order_id, customer_id, ordered_at)
     SELECT current_setting('app.tenant_id', true), coalesce(max(order_id), 0) + 1, $1::int, $2::date FROM orders
     RETURNING order_id`,
    [input.customer_id, date],
  );
  const orderId = Number(created[0]?.order_id);
  await sql(
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT current_setting('app.tenant_id', true), $1::int, t.line_no, t.product_id, t.quantity, p.list_price
       FROM unnest($2::int[], $3::int[]) WITH ORDINALITY AS t(product_id, quantity, line_no)
       JOIN products p ON p.product_id = t.product_id`,
    [orderId, ids, input.items.map((item) => item.quantity)],
  );
  const result = await getOrder(sql, orderId);
  if (!result.ok) throw new Error("The order was inserted but could not be read back");
  return result;
}

// ---- company settings (step 7) ---------------------------------------------------------

export interface Settings {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: number;
}

export const DEFAULT_SETTINGS: Settings = { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 0 };

/** The company's settings, or the defaults when it has never saved any. RLS picks the row. */
export async function getSettings(sql: Sql): Promise<Settings> {
  const rows = await sql("SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold FROM company_settings");
  const row = rows[0];
  return row ? { currency: String(row.currency), fiscal_year_start_month: Number(row.fiscal_year_start_month), sales_threshold: Number(row.sales_threshold) } : DEFAULT_SETTINGS;
}

/** Changes only the fields given; the others keep their value. The company is set by RLS, not by the caller. */
export async function saveSettings(sql: Sql, change: Partial<Settings>): Promise<Settings> {
  const rows = await sql(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
     VALUES (current_setting('app.tenant_id', true), coalesce($1::text, 'USD'), coalesce($2::int, 1), coalesce($3::numeric, 0))
     ON CONFLICT (org_id) DO UPDATE SET
       currency = coalesce($1::text, company_settings.currency),
       fiscal_year_start_month = coalesce($2::int, company_settings.fiscal_year_start_month),
       sales_threshold = coalesce($3::numeric, company_settings.sales_threshold),
       updated_at = now()
     RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold`,
    [change.currency ?? null, change.fiscal_year_start_month ?? null, change.sales_threshold ?? null],
  );
  const row = rows[0];
  if (!row) throw new Error("Settings were not saved");
  return { currency: String(row.currency), fiscal_year_start_month: Number(row.fiscal_year_start_month), sales_threshold: Number(row.sales_threshold) };
}

// ---- show_order_form: the choices the order form offers ---------------------------------

export interface FormOptions {
  customers: { customer_id: number; name: string; city: string }[];
  products: { product_id: number; name: string; list_price: number }[];
  /** True when a list was cut at the limit, so the form can say so. */
  truncated: boolean;
}

const OPTION_LIMIT = 200;

/** The signed-in company's customers and products, for the order form's pick lists. */
export async function formOptions(sql: Sql): Promise<FormOptions> {
  const customers = await sql("SELECT customer_id, name, city FROM customers ORDER BY name, customer_id LIMIT $1", [OPTION_LIMIT + 1]);
  const products = await sql("SELECT product_id, name, list_price::float8 AS list_price FROM products ORDER BY name, product_id LIMIT $1", [OPTION_LIMIT + 1]);
  return {
    customers: customers.slice(0, OPTION_LIMIT).map((r) => ({ customer_id: Number(r.customer_id), name: String(r.name), city: String(r.city) })),
    products: products.slice(0, OPTION_LIMIT).map((r) => ({ product_id: Number(r.product_id), name: String(r.name), list_price: Number(r.list_price) })),
    truncated: customers.length > OPTION_LIMIT || products.length > OPTION_LIMIT,
  };
}

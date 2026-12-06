// The sales report (step 13): the SQL the Workflow's steps run, and the pure functions that
// combine their results. Every function takes a Sql from forTenant, so the company comes from
// row-level security and never from a value we pass.
import type { Row, Sql } from "./db";

export const REPORT_PAGE_SIZE = 500; // orders per page
export const MAX_PAGES = 200; // 100,000 orders: more than this is refused rather than run for ever
export const TOP_N = 10;

export interface MonthTotals { orders: number; units: number; revenue: number }
/** What ONE page of orders adds up to. Small, so it is cheap to keep as a step result. */
export interface PagePartial {
  orders: number;
  months: Record<string, MonthTotals>;
  products: Record<string, { units: number; revenue: number }>;
  customers: Record<string, { orders: number; revenue: number }>;
  /** The last order id of this page when there may be more, otherwise null. */
  nextCursor: number | null;
}

export const emptyTotals = (): PagePartial => ({ orders: 0, months: {}, products: {}, customers: {}, nextCursor: null });

/** Adds a page to the running total. Pure: the same inputs always give the same result (a Workflow replays this). */
export function mergePartial(total: PagePartial, page: PagePartial): PagePartial {
  const out: PagePartial = { orders: total.orders + page.orders, months: { ...total.months }, products: { ...total.products }, customers: { ...total.customers }, nextCursor: page.nextCursor };
  for (const [k, v] of Object.entries(page.months)) {
    const t = out.months[k] ?? { orders: 0, units: 0, revenue: 0 };
    out.months[k] = { orders: t.orders + v.orders, units: t.units + v.units, revenue: t.revenue + v.revenue };
  }
  for (const [k, v] of Object.entries(page.products)) {
    const t = out.products[k] ?? { units: 0, revenue: 0 };
    out.products[k] = { units: t.units + v.units, revenue: t.revenue + v.revenue };
  }
  for (const [k, v] of Object.entries(page.customers)) {
    const t = out.customers[k] ?? { orders: 0, revenue: 0 };
    out.customers[k] = { orders: t.orders + v.orders, revenue: t.revenue + v.revenue };
  }
  return out;
}

const money = (n: number) => Math.round(n * 100) / 100;

/** One page of the year's orders, by order id (keyset paging: the cursor is the last id seen). Read only. */
export async function readPage(sql: Sql, year: number, cursor: number): Promise<PagePartial> {
  const ids = await sql(
    `SELECT order_id FROM orders
      WHERE ordered_at >= make_date($1::int, 1, 1) AND ordered_at < make_date($1::int + 1, 1, 1) AND order_id > $2::int
      ORDER BY order_id LIMIT $3`,
    [year, cursor, REPORT_PAGE_SIZE],
  );
  const orderIds = ids.map((r) => Number(r.order_id));
  const page = emptyTotals();
  if (orderIds.length === 0) return page;
  const lines = await sql(
    `SELECT o.order_id, to_char(o.ordered_at, 'YYYY-MM') AS month, o.customer_id, i.product_id, i.quantity,
            (i.quantity * i.unit_price)::float8 AS revenue
       FROM orders o JOIN order_items i ON i.order_id = o.order_id
      WHERE o.order_id = ANY($1::int[])`,
    [orderIds],
  );
  const monthOf = new Map<number, string>();
  const customerOf = new Map<number, number>();
  for (const l of lines as Row[]) {
    const month = String(l.month);
    const product = String(l.product_id);
    const customer = String(l.customer_id);
    monthOf.set(Number(l.order_id), month);
    customerOf.set(Number(l.order_id), Number(l.customer_id));
    const m = (page.months[month] ??= { orders: 0, units: 0, revenue: 0 });
    m.units += Number(l.quantity);
    m.revenue += Number(l.revenue);
    const p = (page.products[product] ??= { units: 0, revenue: 0 });
    p.units += Number(l.quantity);
    p.revenue += Number(l.revenue);
    (page.customers[customer] ??= { orders: 0, revenue: 0 }).revenue += Number(l.revenue);
  }
  // An order belongs to exactly one page, so counting orders per page never counts one twice.
  for (const [orderId, month] of monthOf) {
    (page.months[month] as MonthTotals).orders += 1;
    const c = page.customers[String(customerOf.get(orderId))];
    if (c) c.orders += 1;
  }
  page.orders = monthOf.size;
  page.nextCursor = orderIds.length === REPORT_PAGE_SIZE ? (orderIds[orderIds.length - 1] ?? null) : null;
  return page;
}

export interface ReportSummary {
  year: number;
  orders: number;
  units: number;
  revenue: number;
  by_month: { month: string; orders: number; units: number; revenue: number }[];
  top_products: { product_id: number; name: string; units: number; revenue: number }[];
  top_customers: { customer_id: number; name: string; orders: number; revenue: number }[];
}

/** Turns the running totals into the report: months in order, the top products and customers with their names. */
export async function buildSummary(sql: Sql, year: number, total: PagePartial): Promise<ReportSummary> {
  const months = Object.entries(total.months).sort(([a], [b]) => a.localeCompare(b));
  const rank = <T extends { revenue: number }>(entries: [string, T][]) => entries.sort(([ak, a], [bk, b]) => b.revenue - a.revenue || Number(ak) - Number(bk)).slice(0, TOP_N);
  const topP = rank(Object.entries(total.products));
  const topC = rank(Object.entries(total.customers));
  const pn = topP.length ? await sql("SELECT product_id, name FROM products WHERE product_id = ANY($1::int[])", [topP.map(([id]) => Number(id))]) : [];
  const cn = topC.length ? await sql("SELECT customer_id, name FROM customers WHERE customer_id = ANY($1::int[])", [topC.map(([id]) => Number(id))]) : [];
  const pName = new Map(pn.map((r) => [Number(r.product_id), String(r.name)]));
  const cName = new Map(cn.map((r) => [Number(r.customer_id), String(r.name)]));
  return {
    year,
    orders: total.orders,
    units: months.reduce((n, [, m]) => n + m.units, 0),
    revenue: money(months.reduce((n, [, m]) => n + m.revenue, 0)),
    by_month: months.map(([month, m]) => ({ month, orders: m.orders, units: m.units, revenue: money(m.revenue) })),
    top_products: topP.map(([id, p]) => ({ product_id: Number(id), name: pName.get(Number(id)) ?? `Product ${id}`, units: p.units, revenue: money(p.revenue) })),
    top_customers: topC.map(([id, c]) => ({ customer_id: Number(id), name: cName.get(Number(id)) ?? `Customer ${id}`, orders: c.orders, revenue: money(c.revenue) })),
  };
}

// ---- the report's own record ---------------------------------------------------------------

export async function startReport(sql: Sql, reportId: string, userId: string, year: number): Promise<void> {
  await sql("INSERT INTO sales_reports (org_id, report_id, requested_by, year, stage) VALUES (current_setting('app.tenant_id', true), $1::uuid, $2, $3, 'queued')", [reportId, userId, year]);
}

/** How many orders the year has: read before the pages, so the report can say how big it is. */
export async function countOrders(sql: Sql, year: number): Promise<number> {
  const rows = await sql("SELECT count(*)::int AS n FROM orders WHERE ordered_at >= make_date($1::int, 1, 1) AND ordered_at < make_date($1::int + 1, 1, 1)", [year]);
  return Number(rows[0]?.n ?? 0);
}

export const pagesFor = (orders: number) => Math.max(1, Math.ceil(orders / REPORT_PAGE_SIZE));

export async function recordOrderCount(sql: Sql, reportId: string, count: number): Promise<void> {
  await sql("UPDATE sales_reports SET order_count = $2, updated_at = now() WHERE report_id = $1::uuid AND status = 'running'", [reportId, count]);
}

/** A large report waits for the person who started it. Only from running. */
export async function needConfirmation(sql: Sql, reportId: string): Promise<void> {
  await sql("UPDATE sales_reports SET status = 'needs_confirmation', stage = 'waiting for your confirmation', updated_at = now() WHERE report_id = $1::uuid AND status = 'running'", [reportId]);
}

/** The answer was yes: back to running. Only from needs_confirmation, so repeating it changes nothing. */
export async function resumeReport(sql: Sql, reportId: string): Promise<void> {
  await sql("UPDATE sales_reports SET status = 'running', stage = 'confirmed', updated_at = now() WHERE report_id = $1::uuid AND status = 'needs_confirmation'", [reportId]);
}

/** Progress for the status tool. Only while running, so a late retry can never move a finished report backwards. */
export async function setStage(sql: Sql, reportId: string, stage: string, pagesRead?: number): Promise<void> {
  await sql("UPDATE sales_reports SET stage = $2, pages_read = coalesce($3::int, pages_read), updated_at = now() WHERE report_id = $1::uuid AND status = 'running'", [reportId, stage, pagesRead ?? null]);
}

/** Running to pending_approval. Repeating it changes nothing (the status guard). */
export async function saveReport(sql: Sql, reportId: string, summary: ReportSummary): Promise<void> {
  await sql("UPDATE sales_reports SET status = 'pending_approval', stage = 'waiting for approval', summary = $2::jsonb, updated_at = now() WHERE report_id = $1::uuid AND status = 'running'", [reportId, JSON.stringify(summary)]);
}

/** Pending_approval to published. Returns false when it was not waiting (already published, refused or expired). */
export async function publishReport(sql: Sql, reportId: string, approvedBy: string): Promise<boolean> {
  const rows = await sql("UPDATE sales_reports SET status = 'published', stage = 'published', approved_by = $2, published_at = now(), updated_at = now() WHERE report_id = $1::uuid AND status = 'pending_approval' RETURNING 1", [reportId, approvedBy]);
  return rows.length > 0;
}

/** Ends a run that is not finished: refused, expired, failed or cancelled. A finished run is left alone. */
export async function closeReport(sql: Sql, reportId: string, status: "refused" | "expired" | "failed" | "cancelled", note: string): Promise<void> {
  await sql("UPDATE sales_reports SET status = $2, stage = $2, note = $3, updated_at = now() WHERE report_id = $1::uuid AND status IN ('running', 'needs_confirmation', 'pending_approval')", [reportId, status, note]);
}

export interface ReportRecord {
  report_id: string;
  status: string;
  stage: string | null;
  pages_read: number;
  order_count: number | null;
  year: number;
  note: string | null;
  requested_by: string;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  summary: ReportSummary | null;
}

/** The starter sees their own runs; an admin sees every run of the company (RLS keeps it to the company). */
export async function getReport(sql: Sql, reportId: string, userId: string, isCompanyAdmin: boolean): Promise<ReportRecord | null> {
  const rows = await sql(
    `SELECT report_id::text AS report_id, status, stage, pages_read, order_count, year, note, requested_by, created_at::text AS created_at, updated_at::text AS updated_at, published_at::text AS published_at, summary
       FROM sales_reports WHERE report_id = $1::uuid AND (requested_by = $2 OR $3::boolean)`,
    [reportId, userId, isCompanyAdmin],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    report_id: String(r.report_id),
    status: String(r.status),
    stage: r.stage === null ? null : String(r.stage),
    pages_read: Number(r.pages_read),
    order_count: r.order_count === null || r.order_count === undefined ? null : Number(r.order_count),
    year: Number(r.year),
    note: r.note === null ? null : String(r.note),
    requested_by: String(r.requested_by),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    published_at: r.published_at === null ? null : String(r.published_at),
    summary: r.summary === null ? null : (typeof r.summary === "string" ? JSON.parse(r.summary) : r.summary) as ReportSummary,
  };
}

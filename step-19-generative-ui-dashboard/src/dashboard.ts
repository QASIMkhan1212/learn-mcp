// The intent-driven dashboard (step 19). The model decides WHICH panels a request needs (for example "how did we do
// last quarter?" -> KPIs + trend + top products); this file supplies the numbers for each panel and nothing else.
// Dates and the forecast are plain functions so they can be tested without a database. Every query runs through
// forTenant (row-level security), so a panel can only ever hold the signed-in company's rows.
import type { Row, Sql } from "./db";

export const PERIODS = ["this_month", "last_month", "this_quarter", "last_quarter", "year_to_date", "last_12_months"] as const;
export type Period = (typeof PERIODS)[number];

export const PANELS = ["kpis", "revenue_trend", "forecast", "top_products", "top_customers", "draft_order", "imports", "reports"] as const;
export type PanelName = (typeof PANELS)[number];
export const MAX_PANELS = 6;
export const TOP_N = 5;

// ---- dates (UTC, as ISO strings) ------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");
/** Month `m` (1 to 12) of year `y` moved by `n` months; works across years in both directions. */
export function addMonths(y: number, m: number, n: number): [number, number] {
  const index = y * 12 + (m - 1) + n;
  return [Math.floor(index / 12), (index % 12 + 12) % 12 + 1];
}
const firstOf = (y: number, m: number) => `${y}-${pad(m)}-01`;
const lastOf = (y: number, m: number) => {
  const [ny, nm] = addMonths(y, m, 1);
  return new Date(Date.UTC(ny, nm - 1, 0)).toISOString().slice(0, 10);
};
export const monthLabel = (y: number, m: number) => `${y}-${pad(m)}`;

export interface PeriodRange {
  key: Period;
  label: string;
  from: string;
  to: string;
  previous_from: string;
  previous_to: string;
  /** True while the period is still running: its numbers will grow. */
  partial: boolean;
}

/**
 * The dates a period name stands for. `fiscalStart` (1 to 12) is the company's fiscal year start month, so a company
 * whose year starts in July gets July to September as its first quarter. The previous period always has the same
 * length, so a KPI comparison is fair.
 */
export function periodRange(period: Period, today: string, fiscalStart = 1): PeriodRange {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const span = (fy: number, fm: number, months: number) => ({ from: firstOf(fy, fm), to: lastOf(...addMonths(fy, fm, months - 1)) });
  const inYear = (offset: number) => (m - fiscalStart + 12) % 12 - offset; // months since the fiscal year (offset 0) or quarter (offset via %3) began
  let cur: { from: string; to: string };
  let prev: { from: string; to: string };
  let label: string;
  switch (period) {
    case "this_month":
      cur = span(y, m, 1);
      prev = span(...addMonths(y, m, -1), 1);
      label = "This month";
      break;
    case "last_month":
      cur = span(...addMonths(y, m, -1), 1);
      prev = span(...addMonths(y, m, -2), 1);
      label = "Last month";
      break;
    case "this_quarter":
    case "last_quarter": {
      const intoQuarter = inYear(0) % 3;
      const start = addMonths(y, m, -intoQuarter - (period === "last_quarter" ? 3 : 0));
      cur = span(...start, 3);
      prev = span(...addMonths(...start, -3), 3);
      label = period === "this_quarter" ? "This quarter" : "Last quarter";
      break;
    }
    case "year_to_date": {
      const start = addMonths(y, m, -inYear(0));
      cur = { from: firstOf(...start), to: today };
      const [py, pm] = addMonths(y, m, -12);
      const prevTo = new Date(Date.UTC(py, pm - 1, Number(today.slice(8, 10))));
      // 29 February one year back: use the last day of that month instead of rolling into March.
      prev = { from: firstOf(...addMonths(...start, -12)), to: prevTo.getUTCMonth() === pm - 1 ? prevTo.toISOString().slice(0, 10) : lastOf(py, pm) };
      label = "Year to date";
      break;
    }
    case "last_12_months":
      cur = { from: firstOf(...addMonths(y, m, -12)), to: lastOf(...addMonths(y, m, -1)) };
      prev = { from: firstOf(...addMonths(y, m, -24)), to: lastOf(...addMonths(y, m, -13)) };
      label = "Last 12 months";
      break;
  }
  return { key: period, label: `${label} (${cur.from} to ${cur.to})`, from: cur.from, to: cur.to, previous_from: prev.from, previous_to: prev.to, partial: cur.to > today };
}

// ---- numbers ----------------------------------------------------------------------------

/** Percent change from `previous` to `current`, one decimal; null when there is nothing to compare with. */
export function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(previous) || previous === 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export interface Forecast {
  values: number[];
  /** How well a straight line fits the history, 0 to 1. Low means the trend is weak. */
  fit: number;
}

/** A straight-line (least squares) trend through the history, carried forward `horizon` steps. Never below zero. */
export function forecastLine(history: number[], horizon: number): Forecast {
  const n = history.length;
  const meanX = (n - 1) / 2;
  const meanY = history.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  history.forEach((y, x) => {
    sxy += (x - meanX) * (y - meanY);
    sxx += (x - meanX) ** 2;
    syy += (y - meanY) ** 2;
  });
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const intercept = meanY - slope * meanX;
  const fit = syy === 0 ? 1 : Math.round(((sxy * sxy) / (sxx * syy)) * 100) / 100;
  const values = Array.from({ length: horizon }, (_, i) => Math.max(0, Math.round((intercept + slope * (n + i)) * 100) / 100));
  return { values, fit };
}

export const FORECAST_HISTORY_MONTHS = 6;
export const FORECAST_MIN_MONTHS_WITH_SALES = 4;
export const FORECAST_HORIZON = 3;

// ---- queries (each runs inside forTenant; the company comes from row-level security) -------

const REVENUE = "sum(i.quantity * i.unit_price)";
const num = (v: unknown) => Number(v ?? 0);

export interface Totals {
  revenue: number;
  orders: number;
  units: number;
  customers: number;
}

export async function totalsBetween(sql: Sql, from: string, to: string): Promise<Totals> {
  const rows = await sql(
    `SELECT coalesce(round(${REVENUE}, 2), 0)::float8 AS revenue,
            count(DISTINCT o.order_id)::int AS orders,
            coalesce(sum(i.quantity), 0)::int AS units,
            count(DISTINCT o.customer_id)::int AS customers
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.ordered_at >= $1::date AND o.ordered_at <= $2::date`,
    [from, to],
  );
  const r = rows[0] ?? {};
  return { revenue: num(r.revenue), orders: num(r.orders), units: num(r.units), customers: num(r.customers) };
}

/** Revenue for every calendar month from `from` to `to`, months with no sales included as 0. */
export async function monthlyRevenue(sql: Sql, from: string, to: string): Promise<{ label: string; value: number; orders: number }[]> {
  const rows = await sql(
    `SELECT to_char(o.ordered_at, 'YYYY-MM') AS month, round(${REVENUE}, 2)::float8 AS revenue, count(DISTINCT o.order_id)::int AS orders
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.ordered_at >= $1::date AND o.ordered_at <= $2::date
      GROUP BY 1 ORDER BY 1`,
    [from, to],
  );
  const byMonth = new Map(rows.map((r) => [String(r.month), r]));
  const out: { label: string; value: number; orders: number }[] = [];
  let [y, m] = [Number(from.slice(0, 4)), Number(from.slice(5, 7))];
  const last = to.slice(0, 7);
  for (let guard = 0; guard < 36; guard++) {
    const label = monthLabel(y, m);
    if (label > last) break;
    const r = byMonth.get(label);
    out.push({ label, value: num(r?.revenue), orders: num(r?.orders) });
    [y, m] = addMonths(y, m, 1);
  }
  return out;
}

export type TopKind = "product" | "customer";
const TOP_SQL: Record<TopKind, string> = {
  product: `SELECT p.name AS label, round(${REVENUE}, 2)::float8 AS revenue, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units
              FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
              JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
             WHERE o.ordered_at >= $1::date AND o.ordered_at <= $2::date
             GROUP BY p.product_id, p.name ORDER BY revenue DESC, label LIMIT $3`,
  customer: `SELECT c.name AS label, round(${REVENUE}, 2)::float8 AS revenue, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units
               FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
               JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
              WHERE o.ordered_at >= $1::date AND o.ordered_at <= $2::date
              GROUP BY c.customer_id, c.name ORDER BY revenue DESC, label LIMIT $3`,
};

export async function topBetween(sql: Sql, kind: TopKind, from: string, to: string, limit = TOP_N): Promise<{ label: string; revenue: number; orders: number; units: number }[]> {
  const rows: Row[] = await sql(TOP_SQL[kind], [from, to, limit]);
  return rows.map((r) => ({ label: String(r.label), revenue: num(r.revenue), orders: num(r.orders), units: num(r.units) }));
}

// ---- panels -----------------------------------------------------------------------------------

export interface KpiItem {
  key: "revenue" | "orders" | "units" | "customers" | "average_order";
  label: string;
  format: "money" | "number";
  value: number;
  previous: number;
  change_pct: number | null;
}

export function kpiItems(cur: Totals, prev: Totals): KpiItem[] {
  const avg = (t: Totals) => (t.orders === 0 ? 0 : Math.round((t.revenue / t.orders) * 100) / 100);
  const item = (key: KpiItem["key"], label: string, format: KpiItem["format"], value: number, previous: number): KpiItem => ({ key, label, format, value, previous, change_pct: percentChange(value, previous) });
  return [
    item("revenue", "Revenue", "money", cur.revenue, prev.revenue),
    item("orders", "Orders", "number", cur.orders, prev.orders),
    item("average_order", "Average order", "money", avg(cur), avg(prev)),
    item("customers", "Customers who ordered", "number", cur.customers, prev.customers),
  ];
}

export type ForecastPanel =
  | { type: "forecast"; status: "ok"; points: { label: string; value: number; kind: "actual" | "forecast" }[]; method: string; fit: number; note: string }
  | { type: "forecast"; status: "not_enough_history"; points: []; method: string; fit: 0; note: string };

/** Last complete months of revenue plus a straight-line trend for the next ones. Says plainly when there is too little history. */
export async function forecastPanel(sql: Sql, today: string): Promise<ForecastPanel> {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const [fy, fm] = addMonths(y, m, -FORECAST_HISTORY_MONTHS);
  const history = await monthlyRevenue(sql, firstOf(fy, fm), lastOf(...addMonths(y, m, -1)));
  const withSales = history.filter((h) => h.value > 0).length;
  const method = `Straight-line trend through the last ${FORECAST_HISTORY_MONTHS} complete months; seasonality, promotions and new customers are not modelled.`;
  if (withSales < FORECAST_MIN_MONTHS_WITH_SALES) {
    return { type: "forecast", status: "not_enough_history", points: [], method, fit: 0, note: `A forecast needs sales in at least ${FORECAST_MIN_MONTHS_WITH_SALES} of the last ${FORECAST_HISTORY_MONTHS} complete months; there are ${withSales}.` };
  }
  const { values, fit } = forecastLine(history.map((h) => h.value), FORECAST_HORIZON);
  const points = [
    ...history.map((h) => ({ label: h.label, value: h.value, kind: "actual" as const })),
    ...values.map((value, i) => ({ label: monthLabel(...addMonths(y, m, i)), value, kind: "forecast" as const })),
  ];
  return { type: "forecast", status: "ok", points, method, fit, note: fit < 0.5 ? "The trend is weak (sales move up and down), so treat this as a rough guide." : "An estimate from the recent trend, not a promise." };
}

/** The runs a person may see: their own, or every run of the company for an admin (row-level security keeps it to the company). */
export async function listReports(sql: Sql, userId: string, isCompanyAdmin: boolean, limit = 5) {
  const rows = await sql(
    `SELECT report_id::text AS report_id, year, status, stage, created_at::text AS created_at
       FROM sales_reports WHERE requested_by = $1 OR $2::boolean ORDER BY created_at DESC LIMIT $3`,
    [userId, isCompanyAdmin, limit],
  );
  return rows.map((r) => ({ report_id: String(r.report_id), year: num(r.year), status: String(r.status), stage: r.stage === null ? null : String(r.stage), created_at: String(r.created_at) }));
}

/** One line per panel, so a client that shows no screen still gets the answer in words. */
export function panelText(panel: { type: string } & Record<string, unknown>, currency: string): string {
  const money = (n: number) => `${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
  switch (panel.type) {
    case "kpis":
      return (panel.items as KpiItem[]).map((k) => `${k.label}: ${k.format === "money" ? money(k.value) : k.value}${k.change_pct === null ? "" : ` (${k.change_pct > 0 ? "+" : ""}${k.change_pct}% vs the previous period)`}`).join("; ");
    case "revenue_trend":
      return `Monthly revenue: ${(panel.points as { label: string; value: number }[]).map((p) => `${p.label} ${money(p.value)}`).join(", ") || "no sales in this period"}`;
    case "forecast": {
      const p = panel as unknown as ForecastPanel;
      return p.status === "ok" ? `Forecast (${p.method}) ${p.points.filter((x) => x.kind === "forecast").map((x) => `${x.label} ${money(x.value)}`).join(", ")}. ${p.note}` : `Forecast not available. ${p.note}`;
    }
    case "top_products":
    case "top_customers":
      return `${panel.type === "top_products" ? "Top products" : "Top customers"}: ${(panel.rows as { label: string; revenue: number }[]).map((r) => `${r.label} ${money(r.revenue)}`).join(", ") || "none in this period"}`;
    case "draft_order":
      return panel.draft ? `Your draft order has ${(panel.draft as { lines: unknown[] }).lines.length} line(s).` : "You have no draft order.";
    case "imports":
      return `Imports: ${(panel.items as { status: string }[]).map((i) => i.status).join(", ") || "none started"}`;
    case "reports":
      return `Reports: ${(panel.items as { year: number; status: string }[]).map((r) => `${r.year} ${r.status}`).join(", ") || "none started"}`;
    default:
      return "";
  }
}

// The dashboard's dates, forecast and panel SQL. Dates and the forecast are pure; the queries run on a real Postgres (PGlite).
import { beforeAll, describe, expect, it } from "vitest";
import { addMonths, forecastLine, forecastPanel, kpiItems, listReports, monthlyRevenue, percentChange, periodRange, PERIODS, topBetween, totalsBetween } from "../../src/dashboard";
import { forTenant } from "../../src/db";
import { buildDatabase, ORG_A, ORG_B, type TestDatabase } from "../../test/sql/harness";

describe("periodRange", () => {
  const r = (p: (typeof PERIODS)[number], today: string, fs = 1) => periodRange(p, today, fs);
  it("this and last month, across a year boundary", () => {
    expect(r("this_month", "2026-12-06")).toMatchObject({ from: "2026-12-01", to: "2026-12-31", previous_from: "2026-11-01", previous_to: "2026-11-30", partial: true });
    expect(r("last_month", "2026-01-15")).toMatchObject({ from: "2025-12-01", to: "2025-12-31", previous_from: "2025-11-01", previous_to: "2025-11-30", partial: false });
    expect(r("last_month", "2024-03-10")).toMatchObject({ from: "2024-02-01", to: "2024-02-29" }); // leap year
  });
  it("calendar quarters", () => {
    expect(r("last_quarter", "2026-12-06")).toMatchObject({ from: "2026-07-01", to: "2026-09-30", previous_from: "2026-04-01", previous_to: "2026-06-30", partial: false });
    expect(r("this_quarter", "2026-12-06")).toMatchObject({ from: "2026-10-01", to: "2026-12-31", partial: true });
    expect(r("last_quarter", "2026-02-10")).toMatchObject({ from: "2025-10-01", to: "2025-12-31", previous_from: "2025-07-01" });
    expect(r("last_quarter", "2026-04-01")).toMatchObject({ from: "2026-01-01", to: "2026-03-31" });
  });
  it("quarters follow the company's fiscal year start month", () => {
    // Fiscal year starts in July: Jul-Sep, Oct-Dec, Jan-Mar, Apr-Jun.
    expect(r("last_quarter", "2026-12-06", 7)).toMatchObject({ from: "2026-07-01", to: "2026-09-30" });
    expect(r("last_quarter", "2026-11-06", 7)).toMatchObject({ from: "2026-07-01", to: "2026-09-30" });
    expect(r("this_quarter", "2026-02-06", 7)).toMatchObject({ from: "2026-01-01", to: "2026-03-31" });
    // Fiscal year starts in April: Apr-Jun, Jul-Sep, Oct-Dec, Jan-Mar.
    expect(r("last_quarter", "2026-12-06", 4)).toMatchObject({ from: "2026-07-01", to: "2026-09-30" });
    expect(r("last_quarter", "2026-02-06", 4)).toMatchObject({ from: "2025-10-01", to: "2025-12-31" });
  });
  it("year to date, from the fiscal year start, compared with the same days a year earlier", () => {
    expect(r("year_to_date", "2026-12-06")).toMatchObject({ from: "2026-01-01", to: "2026-12-06", previous_from: "2025-01-01", previous_to: "2025-12-06", partial: false });
    expect(r("year_to_date", "2026-02-10", 7)).toMatchObject({ from: "2025-07-01", to: "2026-02-10", previous_from: "2024-07-01", previous_to: "2025-02-10" });
    expect(r("year_to_date", "2028-02-29")).toMatchObject({ previous_to: "2027-02-28" }); // no 29 February the year before
  });
  it("the last 12 complete months, compared with the 12 before", () => {
    expect(r("last_12_months", "2026-12-06")).toMatchObject({ from: "2025-12-01", to: "2026-11-30", previous_from: "2024-12-01", previous_to: "2025-11-30" });
    expect(r("last_12_months", "2026-01-02")).toMatchObject({ from: "2025-01-01", to: "2025-12-31" });
  });
  it("always gives a previous period of the same length for the full-period names, and puts the dates in the label", () => {
    for (const p of PERIODS.filter((x) => x !== "year_to_date")) {
      const range = r(p, "2026-12-06");
      const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
      if (p.endsWith("month") || p.endsWith("quarter")) expect(Math.abs(days(range.from, range.to) - days(range.previous_from, range.previous_to))).toBeLessThanOrEqual(3);
      expect(range.label).toContain(range.from);
    }
  });
  it("moves months across years in both directions", () => {
    expect(addMonths(2026, 1, -1)).toEqual([2025, 12]);
    expect(addMonths(2026, 12, 1)).toEqual([2027, 1]);
    expect(addMonths(2026, 3, -27)).toEqual([2023, 12]);
  });
});

describe("numbers", () => {
  it("percent change is null with nothing to compare, and one decimal otherwise", () => {
    expect(percentChange(120, 100)).toBe(20);
    expect(percentChange(80, 100)).toBe(-20);
    expect(percentChange(5, 0)).toBeNull();
    expect(percentChange(1, 3)).toBe(-66.7);
  });
  it("builds the KPIs with the average order value", () => {
    const k = kpiItems({ revenue: 1000, orders: 10, units: 50, customers: 4 }, { revenue: 500, orders: 0, units: 0, customers: 0 });
    expect(k.map((x) => x.key)).toEqual(["revenue", "orders", "average_order", "customers"]);
    expect(k[0]).toMatchObject({ value: 1000, previous: 500, change_pct: 100 });
    expect(k[2]).toMatchObject({ value: 100, previous: 0, change_pct: null });
  });
  it("forecasts a straight line, never below zero, and says how well the line fits", () => {
    expect(forecastLine([100, 200, 300, 400], 2)).toEqual({ values: [500, 600], fit: 1 });
    expect(forecastLine([300, 200, 100], 3).values).toEqual([0, 0, 0]);
    expect(forecastLine([100, 100, 100, 100], 1)).toEqual({ values: [100], fit: 1 });
    const noisy = forecastLine([100, 300, 100, 300, 100, 300], 1);
    expect(noisy.fit).toBeLessThan(0.5);
  });
});

describe("panel queries", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await buildDatabase([ORG_A, ORG_B]);
  });
  const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2]) => forTenant(db.connect, org, fn, { readOnly: true });
  let order = 900000;
  async function sale(org: string, date: string, customer: number, product: number, quantity: number, price = 10) {
    order++;
    await db.pg.query("INSERT INTO orders (org_id, order_id, customer_id, ordered_at) VALUES ($1, $2, $3, $4)", [org, order, customer, date]);
    await db.pg.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, $4, $5)", [org, order, product, quantity, price]);
  }

  it("totals one period, and only for the company asked", async () => {
    await sale(ORG_A, "2040-05-03", 1, 1, 2); // 20
    await sale(ORG_A, "2040-05-20", 2, 2, 3); // 30
    await sale(ORG_B, "2040-05-21", 1, 1, 1000, 99); // another company, a huge sale
    await sale(ORG_A, "2040-06-01", 1, 1, 7); // outside the period
    expect(await as(ORG_A, (sql) => totalsBetween(sql, "2040-05-01", "2040-05-31"))).toEqual({ revenue: 50, orders: 2, units: 5, customers: 2 });
    expect(await as(ORG_A, (sql) => totalsBetween(sql, "2041-01-01", "2041-01-31"))).toEqual({ revenue: 0, orders: 0, units: 0, customers: 0 });
  });

  it("fills months with no sales with 0, so the trend has no gaps", async () => {
    await sale(ORG_A, "2042-01-10", 1, 1, 1);
    await sale(ORG_A, "2042-03-10", 1, 1, 2);
    const months = await as(ORG_A, (sql) => monthlyRevenue(sql, "2042-01-01", "2042-04-30"));
    expect(months).toEqual([
      { label: "2042-01", value: 10, orders: 1 },
      { label: "2042-02", value: 0, orders: 0 },
      { label: "2042-03", value: 20, orders: 1 },
      { label: "2042-04", value: 0, orders: 0 },
    ]);
  });

  it("ranks products and customers by revenue for the period, at most five", async () => {
    for (let p = 1; p <= 3; p++) await sale(ORG_A, "2043-02-02", 1, p, p); // product 3 earns the most
    const products = await as(ORG_A, (sql) => topBetween(sql, "product", "2043-02-01", "2043-02-28"));
    expect(products.map((p) => p.revenue)).toEqual([30, 20, 10]);
    expect(products[0]).toMatchObject({ orders: 1, units: 3 });
    expect((await as(ORG_A, (sql) => topBetween(sql, "customer", "2043-02-01", "2043-02-28", 1)))).toHaveLength(1);
    expect(await as(ORG_A, (sql) => topBetween(sql, "customer", "2044-01-01", "2044-01-31"))).toEqual([]);
  });

  it("forecasts from the last complete months, and abstains when there is too little history", async () => {
    // "today" 2046-07-15: history is 2046-01 .. 2046-06.
    for (const [month, quantity] of [["01", 10], ["02", 20], ["03", 30], ["04", 40], ["05", 50], ["06", 60]] as const) await sale(ORG_A, `2046-${month}-10`, 1, 1, quantity);
    const ok = await as(ORG_A, (sql) => forecastPanel(sql, "2046-07-15"));
    expect(ok.status).toBe("ok");
    expect(ok.points.filter((p) => p.kind === "actual").map((p) => p.value)).toEqual([100, 200, 300, 400, 500, 600]);
    expect(ok.points.filter((p) => p.kind === "forecast")).toEqual([
      { label: "2046-07", value: 700, kind: "forecast" },
      { label: "2046-08", value: 800, kind: "forecast" },
      { label: "2046-09", value: 900, kind: "forecast" },
    ]);
    expect(ok.fit).toBe(1);
    const none = await as(ORG_A, (sql) => forecastPanel(sql, "2050-07-15"));
    expect(none).toMatchObject({ status: "not_enough_history", points: [] });
    expect(none.note).toContain("at least 4");
    // Company B has none of A's history.
    expect((await as(ORG_B, (sql) => forecastPanel(sql, "2046-07-15"))).status).toBe("not_enough_history");
  });

  it("lists report runs: your own, or all of the company's for an admin, never another company's", async () => {
    for (const [org, id, user] of [[ORG_A, "11111111-1111-4111-8111-111111111111", "user-a1"], [ORG_A, "22222222-2222-4222-8222-222222222222", "user-a2"], [ORG_B, "33333333-3333-4333-8333-333333333333", "user-b1"]] as const)
      await db.pg.query("INSERT INTO sales_reports (org_id, report_id, requested_by, year, status) VALUES ($1, $2, $3, 2040, 'running')", [org, id, user]);
    expect((await as(ORG_A, (sql) => listReports(sql, "user-a1", false))).map((r) => r.report_id)).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect((await as(ORG_A, (sql) => listReports(sql, "user-a1", true))).map((r) => r.report_id).sort()).toEqual(["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]);
    expect(await as(ORG_A, (sql) => listReports(sql, "user-b1", false))).toEqual([]);
  });
});

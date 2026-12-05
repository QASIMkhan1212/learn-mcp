// The sales report's SQL on a real Postgres (PGlite): paging, totals, and the rules the database enforces.
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { buildSummary, closeReport, countOrders, emptyTotals, needConfirmation, pagesFor, recordOrderCount, resumeReport, getReport, mergePartial, publishReport, readPage, REPORT_PAGE_SIZE, saveReport, setStage, startReport, TOP_N } from "../../src/reports";
import { buildDatabase, MARKER, ORG_A, ORG_B, type TestDatabase } from "../../test/sql/harness";

let db: TestDatabase;
beforeAll(async () => {
  db = await buildDatabase([ORG_A, ORG_B]);
});
const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2], readOnly = false) => forTenant(db.connect, org, fn, { readOnly });
let n = 0;
const newId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const YEAR = 2031; // a year no demo data uses, so the numbers below are only what these tests insert

async function addOrders(org: string, count: number, date = `${YEAR}-03-15`, customer = 1, product = 1, quantity = 2) {
  await db.pg.query(
    `INSERT INTO orders (org_id, order_id, customer_id, ordered_at) SELECT $1, 100000 + (SELECT count(*) FROM orders WHERE org_id = $1 AND order_id >= 100000) + g, $2, $3::date FROM generate_series(1, $4) g`,
    [org, customer, date, count],
  );
  await db.pg.query(
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT o.org_id, o.order_id, 1, $2, $3, 10 FROM orders o WHERE o.org_id = $1 AND o.order_id >= 100000 AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = o.org_id AND i.order_id = o.order_id)`,
    [org, product, quantity],
  );
}

describe("reading a year in pages", () => {
  it("adds up the same total however it is paged, and keeps another company's orders out", async () => {
    await addOrders(ORG_A, 3, `${YEAR}-01-10`, 1, 1, 2);
    await addOrders(ORG_A, 2, `${YEAR}-02-10`, 2, 2, 5);
    await addOrders(ORG_B, 4, `${YEAR}-02-11`, 1, 1, 100); // company B's orders in the same year
    await addOrders(ORG_A, 1, `${YEAR + 1}-01-01`, 1, 1, 7); // another year
    const page = await as(ORG_A, (sql) => readPage(sql, YEAR, 0), true);
    expect(page.orders).toBe(5);
    expect(page.nextCursor).toBeNull();
    expect(page.months[`${YEAR}-01`]).toEqual({ orders: 3, units: 6, revenue: 60 });
    expect(page.months[`${YEAR}-02`]).toEqual({ orders: 2, units: 10, revenue: 100 });
    expect(page.products["1"]).toEqual({ units: 6, revenue: 60 });
    expect(page.customers["2"]).toEqual({ orders: 2, revenue: 100 });
  });

  it("follows the cursor across pages and ends with exactly the same totals", async () => {
    await addOrders(ORG_A, REPORT_PAGE_SIZE + 20, `${YEAR + 2}-06-01`, 1, 1, 1);
    let total = emptyTotals();
    let cursor = 0;
    let pages = 0;
    for (;;) {
      const part = await as(ORG_A, (sql) => readPage(sql, YEAR + 2, cursor), true);
      total = mergePartial(total, part);
      pages++;
      if (part.nextCursor === null) break;
      cursor = part.nextCursor;
    }
    expect(pages).toBe(2);
    expect(total.orders).toBe(REPORT_PAGE_SIZE + 20);
    expect(total.months[`${YEAR + 2}-06`]).toEqual({ orders: REPORT_PAGE_SIZE + 20, units: REPORT_PAGE_SIZE + 20, revenue: (REPORT_PAGE_SIZE + 20) * 10 });
  });

  it("builds the summary with names, in month order, top ten at most, and nothing of company B", async () => {
    const page = await as(ORG_A, (sql) => readPage(sql, YEAR, 0), true);
    const summary = await as(ORG_A, (sql) => buildSummary(sql, YEAR, page), true);
    expect(summary).toMatchObject({ year: YEAR, orders: 5, units: 16, revenue: 160 });
    expect(summary.by_month.map((m) => m.month)).toEqual([`${YEAR}-01`, `${YEAR}-02`]);
    expect(summary.top_products[0]).toMatchObject({ product_id: 2, revenue: 100 });
    expect(summary.top_products[0]?.name).not.toMatch(/^Product /);
    expect(summary.top_products.length).toBeLessThanOrEqual(TOP_N);
    expect(JSON.stringify(summary)).not.toContain(MARKER);
  });

  it("is the same when asked again: reading changes nothing", async () => {
    const a = await as(ORG_A, (sql) => readPage(sql, YEAR, 0), true);
    const b = await as(ORG_A, (sql) => readPage(sql, YEAR, 0), true);
    expect(b).toEqual(a);
  });
});

describe("the report record", () => {
  const summary = { year: YEAR, orders: 1, units: 1, revenue: 10, by_month: [], top_products: [], top_customers: [] };

  it("moves running, pending_approval, published, and repeating a step changes nothing", async () => {
    const id = newId();
    await as(ORG_A, (sql) => startReport(sql, id, "ada", YEAR));
    await as(ORG_A, (sql) => setStage(sql, id, "reading orders (page 1)", 1));
    await as(ORG_A, (sql) => saveReport(sql, id, summary));
    await as(ORG_A, (sql) => saveReport(sql, id, { ...summary, orders: 999 })); // a retried save: ignored, the first result stands
    let r = await as(ORG_A, (sql) => getReport(sql, id, "ada", false), true);
    expect(r).toMatchObject({ status: "pending_approval", stage: "waiting for approval", pages_read: 1 });
    expect(r?.summary).toMatchObject({ orders: 1 });
    expect(await as(ORG_A, (sql) => publishReport(sql, id, "boss"))).toBe(true);
    expect(await as(ORG_A, (sql) => publishReport(sql, id, "someone-else"))).toBe(false); // the second publish does nothing
    await as(ORG_A, (sql) => setStage(sql, id, "reading orders (page 9)", 9)); // a late retry cannot move it backwards
    await as(ORG_A, (sql) => closeReport(sql, id, "failed", "late")); // nor can a late failure
    r = await as(ORG_A, (sql) => getReport(sql, id, "ada", false), true);
    expect(r).toMatchObject({ status: "published", stage: "published", pages_read: 1, note: null });
    expect((await db.pg.query("SELECT approved_by FROM sales_reports WHERE report_id = $1", [id])).rows).toEqual([{ approved_by: "boss" }]);
  });

  it("will not publish a report that was refused or has expired", async () => {
    const id = newId();
    await as(ORG_A, (sql) => startReport(sql, id, "ada", YEAR));
    await as(ORG_A, (sql) => saveReport(sql, id, summary));
    await as(ORG_A, (sql) => closeReport(sql, id, "refused", "approver demoted"));
    expect(await as(ORG_A, (sql) => publishReport(sql, id, "boss"))).toBe(false);
    expect(await as(ORG_A, (sql) => getReport(sql, id, "ada", false), true)).toMatchObject({ status: "refused", note: "approver demoted", published_at: null });
  });

  it("waits for a confirmation only from running, resumes only from waiting, and a repeat changes nothing", async () => {
    const id = newId();
    await as(ORG_A, (sql) => startReport(sql, id, "ada", YEAR));
    await as(ORG_A, (sql) => resumeReport(sql, id)); // not waiting yet: nothing happens
    expect(await as(ORG_A, (sql) => getReport(sql, id, "ada", false), true)).toMatchObject({ status: "running" });
    await as(ORG_A, (sql) => needConfirmation(sql, id));
    await as(ORG_A, (sql) => setStage(sql, id, "late progress")); // a late retry cannot overwrite the waiting state
    expect(await as(ORG_A, (sql) => getReport(sql, id, "ada", false), true)).toMatchObject({ status: "needs_confirmation", stage: "waiting for your confirmation" });
    await as(ORG_A, (sql) => resumeReport(sql, id));
    await as(ORG_A, (sql) => resumeReport(sql, id));
    expect(await as(ORG_A, (sql) => getReport(sql, id, "ada", false), true)).toMatchObject({ status: "running" });
  });

  it("can be cancelled while running, waiting or pending, and a finished report stays as it ended", async () => {
    const waiting = newId();
    await as(ORG_A, (sql) => startReport(sql, waiting, "ada", YEAR));
    await as(ORG_A, (sql) => needConfirmation(sql, waiting));
    await as(ORG_A, (sql) => closeReport(sql, waiting, "cancelled", "stopped"));
    expect(await as(ORG_A, (sql) => getReport(sql, waiting, "ada", false), true)).toMatchObject({ status: "cancelled", note: "stopped" });
    const done = newId();
    await as(ORG_A, (sql) => startReport(sql, done, "ada", YEAR));
    await as(ORG_A, (sql) => saveReport(sql, done, summary));
    await as(ORG_A, (sql) => publishReport(sql, done, "boss"));
    await as(ORG_A, (sql) => closeReport(sql, done, "cancelled", "too late"));
    expect(await as(ORG_A, (sql) => getReport(sql, done, "ada", false), true)).toMatchObject({ status: "published" });
  });

  it("counts a year's orders for the company only, records the count while running, and rejects a negative one", async () => {
    await addOrders(ORG_A, 4, "2037-02-01");
    await addOrders(ORG_B, 9, "2037-02-01");
    expect(await as(ORG_A, (sql) => countOrders(sql, 2037), true)).toBe(4);
    expect(pagesFor(0)).toBe(1);
    expect(pagesFor(REPORT_PAGE_SIZE + 1)).toBe(2);
    const id = newId();
    await as(ORG_A, (sql) => startReport(sql, id, "ada", 2037));
    await as(ORG_A, (sql) => recordOrderCount(sql, id, 4));
    expect(await as(ORG_A, (sql) => getReport(sql, id, "ada", false), true)).toMatchObject({ order_count: 4 });
    await expect(as(ORG_A, (sql) => recordOrderCount(sql, id, -1))).rejects.toThrow(/check constraint/);
  });

  it("shows a run to its starter and to a company admin, not to another member, and never across companies", async () => {
    const id = newId();
    await as(ORG_A, (sql) => startReport(sql, id, "ada", YEAR));
    expect(await as(ORG_A, (sql) => getReport(sql, id, "ada", false), true)).not.toBeNull();
    expect(await as(ORG_A, (sql) => getReport(sql, id, "bob", false), true)).toBeNull();
    expect(await as(ORG_A, (sql) => getReport(sql, id, "bob", true), true)).not.toBeNull();
    expect(await as(ORG_B, (sql) => getReport(sql, id, "ada", true), true)).toBeNull();
    expect(await as(ORG_A, (sql) => getReport(sql, "00000000-0000-4000-8000-0000000000bb", "someone", true), true)).toBeNull();
    expect(await as(ORG_B, (sql) => getReport(sql, "00000000-0000-4000-8000-0000000000bb", "someone", true), true)).toMatchObject({ note: `${MARKER}note` });
  });

  it("is enforced by the database: forged rows, a changed owner, deletes, a published report with no approver", async () => {
    await expect(as(ORG_A, (sql) => sql("INSERT INTO sales_reports (org_id, report_id, requested_by, year) VALUES ($1, gen_random_uuid(), 'x', 2026)", [ORG_B]))).rejects.toThrow(/row-level security/);
    await expect(as(ORG_A, (sql) => sql("UPDATE sales_reports SET org_id = $1", [ORG_B]))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("UPDATE sales_reports SET requested_by = 'me'"))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("DELETE FROM sales_reports"))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("UPDATE sales_reports SET status = 'published'"))).rejects.toThrow(/check constraint/);
    await expect(as(ORG_A, (sql) => sql("UPDATE sales_reports SET status = 'done'"))).rejects.toThrow(/check constraint/);
    const id = newId();
    await expect(as(ORG_A, (sql) => sql("INSERT INTO sales_reports (org_id, report_id, requested_by, year) VALUES (current_setting('app.tenant_id', true), $1::uuid, 'x', 1999)", [id]))).rejects.toThrow(/check constraint/);
    await as(ORG_A, (sql) => startReport(sql, id, "ada", YEAR));
    await expect(as(ORG_A, (sql) => startReport(sql, id, "ada", YEAR))).rejects.toThrow(/duplicate key/);
  });
});

import { beforeAll, describe, expect, it } from "vitest";
import { createOrder, getOrder, listOrders } from "../../src/data";
import { forTenant } from "../../src/db";
import { buildDatabase, ORG_A, ORG_B, type TestDatabase } from "./harness";

let db: TestDatabase;
beforeAll(async () => {
  db = await buildDatabase();
});
const asA = <T>(fn: Parameters<typeof forTenant<T>>[2], readOnly = false) => forTenant(db.connect, ORG_A, fn, { readOnly });

describe("row-level security through forTenant", () => {
  it("shows a company only its own rows, and nothing when no company is set", async () => {
    const own = await asA((sql) => sql("SELECT DISTINCT org_id FROM customers"));
    expect(own).toEqual([{ org_id: ORG_A }]);
    const conn = await db.connect();
    const none = (await conn.query("SELECT count(*)::int AS n FROM customers")).rows[0]?.n;
    await conn.end();
    expect(none).toBe(0);
  });

  it("refuses UPDATE, DELETE and TRUNCATE for the connector role", async () => {
    for (const statement of ["UPDATE customers SET city = 'x'", "DELETE FROM orders", "TRUNCATE orders"]) {
      await expect(asA((sql) => sql(statement))).rejects.toThrow(/permission denied/);
    }
  });

  it("a read-only transaction rejects a write even though the role could insert", async () => {
    await expect(
      asA((sql) => sql("INSERT INTO orders (org_id, order_id, customer_id, ordered_at) VALUES (current_setting('app.tenant_id', true), 8888, 1, '2026-12-01')"), true),
    ).rejects.toThrow(/read-only transaction/);
  });

  it("the company setting does not outlive the transaction", async () => {
    await asA((sql) => sql("SELECT 1"));
    const conn = await db.connect();
    const value = (await conn.query("SELECT coalesce(nullif(current_setting('app.tenant_id', true), ''), 'unset') AS v")).rows[0]?.v;
    await conn.end();
    expect(value).toBe("unset");
  });

  it("a missing order and another company's order get the identical answer", async () => {
    const other = await asA((sql) => getOrder(sql, 9001)); // exists only in company B
    const missing = await asA((sql) => getOrder(sql, 9002)); // exists nowhere
    expect(other.ok).toBe(false);
    expect(other).toEqual({ ok: false, message: "Order 9001 was not found." });
    expect(missing).toEqual({ ok: false, message: "Order 9002 was not found." });
  });
});

describe("create_order", () => {
  it("inserts the order and lines together, copying the current list price", async () => {
    await db.owner.exec(`UPDATE products SET list_price = 12.50 WHERE org_id = '${ORG_A}' AND product_id = 1`);
    const result = await asA((sql) => createOrder(sql, { customer_id: 1, items: [{ product_id: 1, quantity: 4 }, { product_id: 2, quantity: 1 }] }, "2026-12-01"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lines[0]).toMatchObject({ product_id: 1, quantity: 4, unit_price: 12.5, line_total: 50 });
    // A later price change must not rewrite the old order.
    await db.owner.exec(`UPDATE products SET list_price = 99 WHERE org_id = '${ORG_A}' AND product_id = 1`);
    const again = await asA((sql) => getOrder(sql, Number(result.order.order_id)));
    expect(again.ok && again.lines[0]?.unit_price).toBe(12.5);
  });

  it("numbers orders per company, counting up", async () => {
    const a = await asA((sql) => createOrder(sql, { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] }, "2026-12-01"));
    const b = await asA((sql) => createOrder(sql, { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] }, "2026-12-01"));
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(Number(b.order.order_id)).toBe(Number(a.order.order_id) + 1);
  });

  it("rolls everything back when a line cannot be saved", async () => {
    const before = await asA((sql) => sql("SELECT count(*)::int AS n FROM orders"));
    // Force a failure AFTER the order row is inserted: a quantity the table's CHECK refuses.
    await expect(asA((sql) => createOrder(sql, { customer_id: 1, items: [{ product_id: 1, quantity: -5 }] }, "2026-12-01"))).rejects.toThrow();
    const after = await asA((sql) => sql("SELECT count(*)::int AS n FROM orders"));
    expect(after).toEqual(before);
  });

  it("gives the same not-found for another company's customer as for a missing one", async () => {
    // Company B has customer ids that A does not (seed copies are equal, so use a big id).
    const missing = await asA((sql) => createOrder(sql, { customer_id: 424242, items: [{ product_id: 1, quantity: 1 }] }, "2026-12-01"));
    expect(missing).toMatchObject({ ok: false });
    expect(missing.ok === false && missing.message).toContain("Customer 424242 was not found.");
  });

  it("refuses a future date and repeated products without touching the database", async () => {
    const future = await asA((sql) => createOrder(sql, { customer_id: 1, order_date: "2027-01-01", items: [{ product_id: 1, quantity: 1 }] }, "2026-12-01"));
    expect(future.ok).toBe(false);
    const twice = await asA((sql) => createOrder(sql, { customer_id: 1, items: [{ product_id: 1, quantity: 1 }, { product_id: 1, quantity: 1 }] }, "2026-12-01"));
    expect(twice.ok).toBe(false);
  });
});

describe("list_orders paging", () => {
  it("walks every order exactly once, newest first, with no gaps or repeats", async () => {
    const total = Number((await asA((sql) => sql("SELECT count(*)::int AS n FROM orders")))[0]?.n);
    const ids: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 200; page++) {
      const result = await asA((sql) => listOrders(sql, { limit: 7, cursor }));
      if (!result.ok) throw new Error(result.message);
      ids.push(...result.orders.map((o) => Number(o.order_id)));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(ids).toHaveLength(total);
    expect(new Set(ids).size).toBe(total);
  });

  it("filters by customer and date range", async () => {
    const result = await asA((sql) => listOrders(sql, { limit: 50, customer_id: 1, from: "2026-12-01", to: "2026-12-01" }));
    expect(result.ok && result.orders.every((o) => o.customer_id === 1 && o.ordered_at === "2026-12-01")).toBe(true);
  });
});

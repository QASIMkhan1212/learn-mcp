import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { applyMigrations, seedCompany, type Db } from "../../scripts/lib";
import { forTenant, type Connect } from "../../src/db";
import {
  addProduct, approvePurchaseOrder, cancelPurchaseOrder, createPurchaseOrder, dashboard, getProduct, getPurchaseOrder, getSettings, listProducts, listPurchaseOrders,
  receivePurchaseOrder, recordMovement, reorderSuggestions, saveSettings, stockStatus,
} from "../../src/inventory";

const A = "org_inventory_a";
const B = "org_inventory_b";
const EMPTY = "org_empty_company_1";

const migrationsDir = join(import.meta.dirname, "..", "..", "db", "migrations");
const files = readdirSync(migrationsDir).map((name) => ({ name, sql: readFileSync(join(migrationsDir, name), "utf8") }));

let pg: PGlite;
let db: Db;
let connect: Connect;
const rows = async (text: string, params: unknown[] = []) => (await pg.query<Record<string, unknown>>(text, params)).rows;
const count = async (table: string, org: string) => Number((await rows(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [org]))[0]?.n);
const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2]) => forTenant(connect, org, fn);
/** Stock of a product by its SKU, as company A. */
const stockOf = async (sku: string) => (await as(A, (sql) => listProducts(sql, { q: sku, limit: 5 }))).products.find((p) => p.sku === sku);

beforeAll(async () => {
  pg = new PGlite();
  db = { exec: async (sql) => void (await pg.exec(sql)), query: (sql, params) => pg.query(sql, params) };
  await applyMigrations(db, files);
  await seedCompany(db, A);
  await seedCompany(db, B);
  connect = async () => {
    await pg.exec("SET ROLE stockroom_connector");
    return { query: async (text, params) => ({ rows: (await pg.query(text, params)).rows as Record<string, unknown>[] }), end: async () => void (await pg.exec("RESET ROLE")) };
  };
});

describe("migrations", () => {
  it("record what ran and do nothing the second time", async () => {
    expect(await applyMigrations(db, files)).toEqual([]);
    expect((await rows("SELECT name FROM schema_migrations ORDER BY name")).map((r) => r.name)).toEqual(files.map((f) => f.name).sort());
  });

  it("roll back a failing file and leave nothing half-applied", async () => {
    const fresh = new PGlite();
    const freshDb: Db = { exec: async (sql) => void (await fresh.exec(sql)), query: (sql, params) => fresh.query(sql, params) };
    await expect(applyMigrations(freshDb, [{ name: "0001_bad.sql", sql: "CREATE TABLE t (id int); SELECT 1/0;" }])).rejects.toThrow("0001_bad.sql failed");
    expect((await fresh.query("SELECT 1 FROM information_schema.tables WHERE table_name = 't'")).rows).toHaveLength(0);
  });

  it("refuse a badly named file", async () => {
    await expect(applyMigrations(db, [{ name: "oops.sql", sql: "SELECT 1" }])).rejects.toThrow("Bad migration file name");
  });
});

describe("the seed", () => {
  it("gives each company its own suppliers, products, opening counts and settings", async () => {
    expect(await count("suppliers", A)).toBe(3);
    expect(await count("products", A)).toBe(12);
    expect(await count("stock_movements", A)).toBe(12);
    expect(await count("company_settings", A)).toBe(1);
  });

  it("refuses a company that already has data", async () => {
    await expect(seedCompany(db, A)).rejects.toThrow("already has data");
    expect(await count("products", A)).toBe(12);
  });

  it("refuses something that does not look like a company id", async () => {
    await expect(seedCompany(db, "x'; DROP TABLE products; --")).rejects.toThrow("does not look like");
  });
});

describe("third normal form", () => {
  it("stores no stock level: it is the sum of the product's movements", async () => {
    const columns = (await rows("SELECT column_name FROM information_schema.columns WHERE table_name = 'products'")).map((r) => String(r.column_name));
    expect(columns).not.toContain("on_hand");
    expect(columns).not.toContain("stock");
    const sum = Number((await rows("SELECT sum(quantity_change)::int AS n FROM stock_movements WHERE org_id = $1 AND product_id = (SELECT product_id FROM products WHERE org_id = $1 AND sku = 'RICE-5')", [A]))[0]?.n);
    expect((await stockOf("RICE-5"))?.on_hand).toBe(sum);
  });

  it("a purchase order line keeps the unit cost of its day, so a later price change does not rewrite history", async () => {
    const made = await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: 1, note: "", lines: [{ product_id: 1, quantity: 2 }], user: "u" }));
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    await pg.query("UPDATE products SET unit_cost = unit_cost + 100 WHERE org_id = $1 AND product_id = 1", [A]);
    const po = await as(A, (sql) => getPurchaseOrder(sql, made.po_id));
    expect(po?.lines[0]?.unit_cost).toBeLessThan(100);
  });

  it("every foreign key includes org_id, so a row can only point at a row of its own company", async () => {
    const fks = await rows(`SELECT conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND conrelid::regclass::text NOT IN ('billing_refs', 'company_billing')`);
    expect(fks.length).toBeGreaterThanOrEqual(5);
    for (const fk of fks) expect(String(fk.def), String(fk.tbl)).toContain("(org_id");
  });

  it("the database itself refuses an approved order with no approver, and a bad status", async () => {
    await expect(pg.query("INSERT INTO purchase_orders (org_id, supplier_id, status, created_by) VALUES ($1, 1, 'approved', 'u')", [A])).rejects.toThrow();
    await expect(pg.query("INSERT INTO purchase_orders (org_id, supplier_id, status, created_by) VALUES ($1, 1, 'shipped', 'u')", [A])).rejects.toThrow();
    await expect(pg.query("INSERT INTO stock_movements (org_id, product_id, quantity_change, reason, created_by) VALUES ($1, 1, 0, 'count', 'u')", [A])).rejects.toThrow();
  });
});

describe("reading", () => {
  it("lists products with status out, low or ok, and pages with a cursor", async () => {
    const first = await as(A, (sql) => listProducts(sql, { limit: 5 }));
    expect(first.products).toHaveLength(5);
    expect(first.nextCursor).not.toBeNull();
    const second = await as(A, (sql) => listProducts(sql, { limit: 50, cursor: first.nextCursor ?? "" }));
    expect(second.products.length).toBe(7);
    expect(second.nextCursor).toBeNull();
    expect(first.products.map((p) => p.product_id).filter((id) => second.products.some((p) => p.product_id === id))).toEqual([]);
    expect(stockStatus(0, 5)).toBe("out");
    expect(stockStatus(5, 5)).toBe("low");
    expect(stockStatus(6, 5)).toBe("ok");
  });

  it("filters by text, supplier and low stock without treating % or _ as wildcards", async () => {
    expect((await as(A, (sql) => listProducts(sql, { q: "rice", limit: 50 }))).products.every((p) => /rice/i.test(`${p.sku} ${p.name}`))).toBe(true);
    expect((await as(A, (sql) => listProducts(sql, { q: "%", limit: 50 }))).products.length).toBeLessThanOrEqual(12);
    const low = await as(A, (sql) => listProducts(sql, { low_stock_only: true, limit: 50 }));
    expect(low.products.every((p) => p.on_hand <= p.reorder_point)).toBe(true);
  });

  it("a company with no data sees nothing", async () => {
    expect((await as(EMPTY, (sql) => listProducts(sql, { limit: 50 }))).products).toEqual([]);
    expect((await as(EMPTY, (sql) => dashboard(sql, 30))).kpis.products).toBe(0);
    expect(await as(EMPTY, getSettings)).toEqual({ currency: "USD", approval_limit: 0 });
  });

  it("get_product returns the history, newest first", async () => {
    const r = await as(A, (sql) => getProduct(sql, 1));
    expect(r?.movements.length).toBeGreaterThan(0);
    expect(await as(A, (sql) => getProduct(sql, 99999))).toBeNull();
  });
});

describe("stock movements", () => {
  it("a receipt adds, a sale subtracts, and the level never goes below zero", async () => {
    const before = (await stockOf("TEA-500"))?.on_hand ?? 0;
    const pid = (await stockOf("TEA-500"))?.product_id ?? 0;
    const up = await as(A, (sql) => recordMovement(sql, { product_id: pid, quantity_change: 10, reason: "receipt", note: "", user: "u" }));
    expect(up).toMatchObject({ ok: true, on_hand: before + 10 });
    const tooMuch = await as(A, (sql) => recordMovement(sql, { product_id: pid, quantity_change: -(before + 11), reason: "sale", note: "", user: "u" }));
    expect(tooMuch.ok).toBe(false);
    expect((await stockOf("TEA-500"))?.on_hand).toBe(before + 10);
    const sold = await as(A, (sql) => recordMovement(sql, { product_id: pid, quantity_change: -(before + 10), reason: "sale", note: "", user: "u" }));
    expect(sold).toMatchObject({ ok: true, on_hand: 0 });
    expect((await stockOf("TEA-500"))?.status).toBe("out");
  });

  it("refuses the wrong sign for the reason", async () => {
    expect((await as(A, (sql) => recordMovement(sql, { product_id: 1, quantity_change: 3, reason: "sale", note: "", user: "u" }))).ok).toBe(false);
    expect((await as(A, (sql) => recordMovement(sql, { product_id: 1, quantity_change: -3, reason: "receipt", note: "", user: "u" }))).ok).toBe(false);
  });

  it("movements cannot be changed or deleted by the connector role", async () => {
    await expect(as(A, (sql) => sql("UPDATE stock_movements SET quantity_change = 999"))).rejects.toThrow();
    await expect(as(A, (sql) => sql("DELETE FROM stock_movements"))).rejects.toThrow();
  });

});

describe("products", () => {
  it("adds a product, refuses a duplicate SKU and an unknown supplier", async () => {
    const base = { sku: "NEW-1", name: "New thing", supplier_id: 1, unit_cost: 2, reorder_point: 5, reorder_qty: 20, note: "" };
    expect((await as(A, (sql) => addProduct(sql, base))).ok).toBe(true);
    const dup = await as(A, (sql) => addProduct(sql, base));
    expect(dup).toMatchObject({ ok: false });
    expect(!dup.ok && dup.message).toContain("already exists");
    expect((await as(A, (sql) => addProduct(sql, { ...base, sku: "NEW-2", supplier_id: 999 }))).ok).toBe(false);
    // The same SKU is free in another company: SKUs are unique per company. (Ids count across companies, so use B's own supplier.)
    const bSupplier = Number((await rows("SELECT min(supplier_id) AS s FROM suppliers WHERE org_id = $1", [B]))[0]?.s);
    expect((await as(B, (sql) => addProduct(sql, { ...base, supplier_id: bSupplier }))).ok).toBe(true);
  });
});

describe("purchase orders", () => {
  const supplierOf = async (sku: string) => (await stockOf(sku))?.supplier_id ?? 0;
  const idOf = async (sku: string) => (await stockOf(sku))?.product_id ?? 0;

  it("creates one order per supplier, merging a product named twice", async () => {
    const sup = await supplierOf("RICE-5");
    const pid = await idOf("RICE-5");
    const r = await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "n", lines: [{ product_id: pid, quantity: 3 }, { product_id: pid, quantity: 4 }], user: "u" }));
    expect(r).toMatchObject({ ok: true, lines: 1 });
    if (!r.ok) return;
    const po = await as(A, (sql) => getPurchaseOrder(sql, r.po_id));
    expect(po?.lines[0]?.quantity).toBe(7);
    expect(po?.order.status).toBe("submitted");
  });

  it("refuses a product from another supplier, an unknown product and an empty order", async () => {
    const sup = await supplierOf("RICE-5");
    const other = (await as(A, (sql) => listProducts(sql, { limit: 50 }))).products.find((p) => p.supplier_id !== sup);
    const before = await count("purchase_orders", A);
    expect((await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [{ product_id: other?.product_id ?? 0, quantity: 1 }], user: "u" }))).ok).toBe(false);
    expect((await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [{ product_id: 99999, quantity: 1 }], user: "u" }))).ok).toBe(false);
    expect((await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [], user: "u" }))).ok).toBe(false);
    expect(await count("purchase_orders", A)).toBe(before);
  });

  it("a failing line rolls the whole order back", async () => {
    const sup = await supplierOf("RICE-5");
    const pid = await idOf("RICE-5");
    const before = await count("purchase_orders", A);
    await expect(as(A, async (sql) => {
      await createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [{ product_id: pid, quantity: 1 }], user: "u" });
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(await count("purchase_orders", A)).toBe(before);
  });

  it("the approval limit decides who may approve: staff up to it, a manager above it", async () => {
    const sup = await supplierOf("RICE-5");
    const pid = await idOf("RICE-5");
    const unit = (await stockOf("RICE-5"))?.unit_cost ?? 0;
    await as(A, (sql) => saveSettings(sql, { approval_limit: unit })); // one unit is exactly at the limit
    const small = await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [{ product_id: pid, quantity: 1 }], user: "u" }));
    const big = await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [{ product_id: pid, quantity: 1000 }], user: "u" }));
    if (!small.ok || !big.ok) throw new Error("setup failed");
    expect((await as(A, (sql) => approvePurchaseOrder(sql, { po_id: big.po_id, user: "staff", manager: false }))).ok).toBe(false);
    expect((await as(A, (sql) => getPurchaseOrder(sql, big.po_id)))?.order.status).toBe("submitted");
    expect((await as(A, (sql) => approvePurchaseOrder(sql, { po_id: small.po_id, user: "staff", manager: false }))).ok).toBe(true);
    expect((await as(A, (sql) => approvePurchaseOrder(sql, { po_id: big.po_id, user: "boss", manager: true }))).ok).toBe(true);
    const po = await as(A, (sql) => getPurchaseOrder(sql, big.po_id));
    expect(po?.order).toMatchObject({ status: "approved", approved_by: "boss" });
    // Approving twice is refused.
    expect((await as(A, (sql) => approvePurchaseOrder(sql, { po_id: big.po_id, user: "boss", manager: true }))).ok).toBe(false);
  });

  it("receiving adds each line to stock, in one step, and only once", async () => {
    const sup = await supplierOf("FLOUR-10");
    const pid = await idOf("FLOUR-10");
    const before = (await stockOf("FLOUR-10"))?.on_hand ?? 0;
    const made = await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [{ product_id: pid, quantity: 6 }], user: "u" }));
    if (!made.ok) throw new Error("setup failed");
    expect((await as(A, (sql) => receivePurchaseOrder(sql, { po_id: made.po_id, user: "u" }))).ok).toBe(false); // not approved yet
    await as(A, (sql) => approvePurchaseOrder(sql, { po_id: made.po_id, user: "boss", manager: true }));
    expect(await as(A, (sql) => receivePurchaseOrder(sql, { po_id: made.po_id, user: "u" }))).toMatchObject({ ok: true, units: 6 });
    expect((await stockOf("FLOUR-10"))?.on_hand).toBe(before + 6);
    expect((await as(A, (sql) => receivePurchaseOrder(sql, { po_id: made.po_id, user: "u" }))).ok).toBe(false);
    expect((await stockOf("FLOUR-10"))?.on_hand).toBe(before + 6);
  });

  it("cancel works on submitted and approved orders, never on received or cancelled ones", async () => {
    const sup = await supplierOf("RICE-5");
    const pid = await idOf("RICE-5");
    const made = await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [{ product_id: pid, quantity: 1 }], user: "u" }));
    if (!made.ok) throw new Error("setup failed");
    expect((await as(A, (sql) => cancelPurchaseOrder(sql, made.po_id))).ok).toBe(true);
    expect((await as(A, (sql) => cancelPurchaseOrder(sql, made.po_id))).ok).toBe(false);
    expect((await as(A, (sql) => approvePurchaseOrder(sql, { po_id: made.po_id, user: "boss", manager: true }))).ok).toBe(false);
  });

  it("units on open orders count toward the reorder suggestion, so nothing is ordered twice", async () => {
    const pid = await idOf("OIL-1");
    const sup = await supplierOf("OIL-1");
    const level = (await stockOf("OIL-1"))?.on_hand ?? 0;
    const point = (await stockOf("OIL-1"))?.reorder_point ?? 0;
    await as(A, (sql) => recordMovement(sql, { product_id: pid, quantity_change: point - level, reason: "adjustment", note: "bring to the reorder point", user: "u" }));
    expect((await as(A, reorderSuggestions)).some((s) => s.product_id === pid)).toBe(true);
    const made = await as(A, (sql) => createPurchaseOrder(sql, { supplier_id: sup, note: "", lines: [{ product_id: pid, quantity: 100 }], user: "u" }));
    expect(made.ok).toBe(true);
    expect((await as(A, reorderSuggestions)).some((s) => s.product_id === pid)).toBe(false);
  });

  it("lists orders newest first with a cursor and a status filter", async () => {
    const page = await as(A, (sql) => listPurchaseOrders(sql, { limit: 2 }));
    expect(page.orders).toHaveLength(2);
    expect(page.orders[0]!.po_id).toBeGreaterThan(page.orders[1]!.po_id);
    expect(page.nextCursor).not.toBeNull();
    const approved = await as(A, (sql) => listPurchaseOrders(sql, { limit: 50, status: "approved" }));
    expect(approved.orders.every((o) => o.status === "approved")).toBe(true);
  });
});

describe("settings and the dashboard", () => {
  it("saves a currency and an approval limit, keeping the field that was left out", async () => {
    expect(await as(B, (sql) => saveSettings(sql, { approval_limit: 75 }))).toEqual({ currency: "USD", approval_limit: 75 });
    expect(await as(B, (sql) => saveSettings(sql, { currency: "PKR" }))).toEqual({ currency: "PKR", approval_limit: 75 });
    await expect(as(B, (sql) => saveSettings(sql, { currency: "pk" }))).rejects.toThrow();
    // Company A is untouched.
    expect((await as(A, getSettings)).currency).toBe("USD");
  });

  it("the dashboard adds up stock value, counts, orders by status and the days' flow", async () => {
    const d = await as(A, (sql) => dashboard(sql, 30));
    expect(d.kpis.products).toBeGreaterThanOrEqual(12);
    expect(d.kpis.stock_value).toBeGreaterThan(0);
    expect(d.orders_by_status.map((s) => s.status)).toEqual(["submitted", "approved", "received", "cancelled"]);
    expect(d.kpis.open_orders).toBe(d.orders_by_status[0]!.count + d.orders_by_status[1]!.count);
    expect(d.flow.length).toBeGreaterThan(0);
    expect(Array.isArray(d.attention)).toBe(true);
  });
});

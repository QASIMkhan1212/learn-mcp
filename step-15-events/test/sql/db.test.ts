import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { applyMigrations, seedCompany, type Db } from "../../scripts/lib";
import {
  ANOMALY_QUERIES,
  FLAT_QUESTIONS,
  FLAT_QUESTION_NAMES,
  QUESTIONS,
  QUESTION_NAMES,
  SCHEMA_QUERIES,
} from "../../src/queries";

const DEMO = "org_demo";
const OTHER = "org_other_company_1";
const EMPTY = "org_empty_company_1";

const migrationsDir = join(import.meta.dirname, "..", "..", "db", "migrations");
const files = readdirSync(migrationsDir).map((name) => ({ name, sql: readFileSync(join(migrationsDir, name), "utf8") }));

let pg: PGlite;
let db: Db;
const rows = async (text: string, params: unknown[] = []) => (await pg.query<Record<string, unknown>>(text, params)).rows;
const count = async (table: string, org: string) => Number((await rows(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [org]))[0]?.n);

beforeAll(async () => {
  pg = new PGlite({ extensions: { vector } });
  db = { exec: async (sql) => void (await pg.exec(sql)), query: (sql, params) => pg.query(sql, params) };
  await applyMigrations(db, files);
  await seedCompany(db, OTHER);
});

describe("migrations", () => {
  it("record what ran and do nothing the second time", async () => {
    const again = await applyMigrations(db, files);
    expect(again).toEqual([]);
    const done = await rows("SELECT name FROM schema_migrations ORDER BY name");
    expect(done.map((r) => r.name)).toEqual(files.map((f) => f.name).sort());
  });

  it("roll back a failing file and leave nothing half-applied", async () => {
    const fresh = new PGlite({ extensions: { vector } });
    const freshDb: Db = { exec: async (sql) => void (await fresh.exec(sql)), query: (sql, params) => fresh.query(sql, params) };
    await expect(
      applyMigrations(freshDb, [{ name: "0001_bad.sql", sql: "CREATE TABLE t (id int); SELECT 1/0;" }]),
    ).rejects.toThrow("0001_bad.sql failed");
    const tables = await fresh.query("SELECT 1 FROM information_schema.tables WHERE table_name = 't'");
    expect(tables.rows).toHaveLength(0);
  });

  it("refuse a badly named file", async () => {
    await expect(applyMigrations(db, [{ name: "oops.sql", sql: "SELECT 1" }])).rejects.toThrow("Bad migration file name");
  });
});

describe("normalizing the flat sheet", () => {
  it("1NF: every cell holds one value (several products in a cell became several rows)", async () => {
    expect(await count("staging.flat_sales", DEMO)).toBe(368);
    expect(await count("staging.sales_1nf", DEMO)).toBe(375);
    const multi = await rows("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE product_name LIKE '%;%'");
    expect(multi[0]?.n).toBe(0);
  });

  it("3NF: one row per customer, product, category, order and line", async () => {
    expect(await count("customers", DEMO)).toBe(12);
    expect(await count("products", DEMO)).toBe(20);
    expect(await count("categories", DEMO)).toBe(6);
    expect(await count("orders", DEMO)).toBe(150);
    expect(await count("order_items", DEMO)).toBe(375);
  });

  it("keeps the total revenue identical in both designs", async () => {
    const flat = await rows("SELECT sum(quantity * unit_price)::float8 AS t FROM staging.sales_1nf WHERE org_id = $1", [DEMO]);
    const norm = await rows("SELECT sum(quantity * unit_price)::float8 AS t FROM order_items WHERE org_id = $1", [DEMO]);
    expect(norm[0]?.t).toBe(flat[0]?.t);
  });

  it("keeps the price paid on old orders even though the list price changed", async () => {
    const oil = await rows(
      `SELECT min(i.unit_price)::float8 AS low, max(i.unit_price)::float8 AS high, p.list_price::float8 AS list
         FROM products p JOIN order_items i USING (org_id, product_id)
        WHERE p.org_id = $1 AND p.name = 'Sunflower Oil 1L' GROUP BY p.list_price`,
      [DEMO],
    );
    expect(oil[0]).toEqual({ low: 780, high: 820, list: 820 });
  });

  it("settled the customer with two cities on the latest city", async () => {
    const c = await rows("SELECT city FROM customers WHERE org_id = $1 AND name = 'Karachi Foods Ltd'", [DEMO]);
    expect(c[0]?.city).toBe("Lahore");
  });
});

describe("the flat design's anomalies (what normalizing fixed)", () => {
  it("update anomaly: one customer has two cities, one product has two prices", async () => {
    const cities = await rows(ANOMALY_QUERIES.customersWithSeveralCities, [DEMO]);
    expect(cities).toHaveLength(1);
    expect(cities[0]?.customer).toBe("Karachi Foods Ltd");
    expect(cities[0]?.cities).toEqual(["Karachi", "Lahore"]);
    const prices = await rows(ANOMALY_QUERIES.productsWithSeveralPrices, [DEMO]);
    expect(prices.map((p) => p.product)).toEqual(["Sunflower Oil 1L"]);
  });

  it("1NF violation: some cells hold several products", async () => {
    const n = await rows(ANOMALY_QUERIES.rowsWithSeveralProductsInOneCell, [DEMO]);
    expect(Number(n[0]?.n)).toBeGreaterThan(0);
  });

  it("insert anomaly: a customer with no orders cannot be in the sheet, but can be in the tables", async () => {
    const missing = await rows(ANOMALY_QUERIES.customersMissingFromSheet, [DEMO]);
    expect(missing.map((m) => m.customer)).toEqual(["Sukkur Stationers"]);
    const none = await rows(QUESTIONS.customers_without_orders.sql, [DEMO, 10]);
    expect(none.map((r) => r.customer)).toEqual(["Sukkur Stationers"]);
  });
});

describe("the ten questions", () => {
  it.each([...QUESTION_NAMES])("%s answers for a company with data", async (name) => {
    const q = QUESTIONS[name];
    const result = await rows(q.sql, q.takesLimit ? [DEMO, 5] : [DEMO]);
    expect(result.length).toBeGreaterThan(0);
  });

  it.each([...QUESTION_NAMES])("%s returns the same answer for a seeded copy of the company", async (name) => {
    const q = QUESTIONS[name];
    const a = await rows(q.sql, q.takesLimit ? [DEMO, 5] : [DEMO]);
    const b = await rows(q.sql, q.takesLimit ? [OTHER, 5] : [OTHER]);
    expect(b).toEqual(a);
  });

  it.each([...QUESTION_NAMES])("%s returns nothing for a company with no data", async (name) => {
    const q = QUESTIONS[name];
    const result = await rows(q.sql, q.takesLimit ? [EMPTY, 5] : [EMPTY]);
    // average_order_value is an aggregate over zero rows: one row of nulls and a zero count
    if (name === "average_order_value") expect(result[0]?.orders).toBe(0);
    else if (name === "slowest_products" || name === "customers_without_orders") expect(result).toEqual([]);
    else expect(result).toEqual([]);
  });

  it("monthly_revenue covers January to December in order", async () => {
    const result = await rows(QUESTIONS.monthly_revenue.sql, [DEMO]);
    const months = result.map((r) => r.month);
    expect(months).toEqual([...months].sort());
    expect(months[0]).toBe("2026-01");
  });

  it("ranking questions honour the limit", async () => {
    expect(await rows(QUESTIONS.top_products.sql, [DEMO, 3])).toHaveLength(3);
    expect(await rows(QUESTIONS.best_customers.sql, [DEMO, 2])).toHaveLength(2);
  });

  it("price_history finds the one product whose price changed", async () => {
    const result = await rows(QUESTIONS.price_history.sql, [DEMO, 10]);
    expect(result.map((r) => r.product)).toEqual(["Sunflower Oil 1L"]);
  });
});

describe("flat versus normalized answers", () => {
  it.each([...FLAT_QUESTION_NAMES])("%s runs on the flat design", async (name) => {
    const q = QUESTIONS[name];
    const flat = await rows(FLAT_QUESTIONS[name], q.takesLimit ? [DEMO, 50] : [DEMO]);
    expect(flat.length).toBeGreaterThan(0);
  });

  it("revenue_by_city differs: the flat sheet splits one customer across two cities", async () => {
    const flat = await rows(FLAT_QUESTIONS.revenue_by_city, [DEMO]);
    const norm = await rows(QUESTIONS.revenue_by_city.sql, [DEMO]);
    expect(flat.length).toBe(norm.length + 1);
    expect(flat.map((r) => r.city)).toContain("Karachi");
    expect(norm.map((r) => r.city)).not.toContain("Karachi");
  });

  it("monthly_revenue agrees: the flat sheet is not wrong everywhere", async () => {
    expect(await rows(FLAT_QUESTIONS.monthly_revenue, [DEMO])).toEqual(await rows(QUESTIONS.monthly_revenue.sql, [DEMO]));
  });
});

describe("one company can never point at another company's rows", () => {
  it("rejects an order line that references another company's product", async () => {
    await expect(
      pg.query(
        `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         SELECT $1, order_id, 99, (SELECT min(product_id) FROM products WHERE org_id = $2), 1, 1
           FROM orders WHERE org_id = $1 LIMIT 1`,
        [OTHER, DEMO],
      ),
    ).resolves.toBeDefined(); // same ids exist in both companies, so this one is legal
    // A product id that only exists in the demo company must be rejected for the other company.
    await pg.query("INSERT INTO products (org_id, product_id, category_id, name, list_price) SELECT $1, 999, min(category_id), 'Demo only', 1 FROM categories WHERE org_id = $1", [DEMO]);
    await expect(
      pg.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, min(order_id), 100, 999, 1, 1 FROM orders WHERE org_id = $1", [OTHER]),
    ).rejects.toThrow(/foreign key/i);
    // Leave the data as we found it, so later tests see the seeded copy unchanged.
    await pg.query("DELETE FROM order_items WHERE org_id = $1 AND line_no = 99", [OTHER]);
    await pg.query("DELETE FROM products WHERE org_id = $1 AND product_id = 999", [DEMO]);
  });

  it("rejects bad values with CHECK, NOT NULL and UNIQUE constraints", async () => {
    await expect(pg.query("INSERT INTO customers VALUES ($1, 500, 'X', 'no-at-sign', 'Karachi')", [EMPTY])).rejects.toThrow();
    await expect(pg.query("INSERT INTO customers VALUES ($1, 501, 'X', 'a@b.example', NULL)", [EMPTY])).rejects.toThrow();
    await expect(pg.query("INSERT INTO products VALUES ($1, 1, 1, 'Dup', -5)", [EMPTY])).rejects.toThrow();
    await pg.query("INSERT INTO customers VALUES ($1, 502, 'Y', 'dup@b.example', 'Lahore')", [EMPTY]);
    await expect(pg.query("INSERT INTO customers VALUES ($1, 503, 'Z', 'dup@b.example', 'Lahore')", [EMPTY])).rejects.toThrow(/unique/i);
  });
});

describe("seeding a company", () => {
  it("refuses a company that already has data, the demo company, and a malformed id", async () => {
    await expect(seedCompany(db, OTHER)).rejects.toThrow("already has data");
    await expect(seedCompany(db, DEMO)).rejects.toThrow("demo company");
    await expect(seedCompany(db, "x'; DROP TABLE customers; --")).rejects.toThrow("does not look like");
  });

  it("copies every table", async () => {
    for (const t of ["staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.order_lines_2nf", "customers", "products", "categories", "orders"]) {
      expect(await count(t, OTHER)).toBe(await count(t, DEMO));
    }
  });
});

describe("describe_schema queries", () => {
  it("list columns and keys of the sales tables", async () => {
    const wanted = ["customers", "order_items", "flat_sales"];
    const columns = await rows(SCHEMA_QUERIES.columns, [wanted]);
    expect(columns.filter((c) => c.table_name === "customers").map((c) => c.column_name)).toEqual(["org_id", "customer_id", "name", "email", "city"]);
    expect(columns.some((c) => c.table_name === "flat_sales" && c.column_name === "customer_city")).toBe(true);
    const constraints = await rows(SCHEMA_QUERIES.constraints, [wanted]);
    const pk = constraints.find((c) => c.table_name === "order_items" && c.kind === "p");
    expect(pk?.definition).toContain("(org_id, order_id, line_no)");
    expect(constraints.filter((c) => c.table_name === "order_items" && c.kind === "f")).toHaveLength(2);
  });
});

// Cross-tenant tests at the data layer, on two real Postgres databases (PGlite): the SHARED
// database (companies A and B, separated by row-level security) and a DEDICATED database
// (enterprise company E, plus a decoy). The same migrations ran on both.
import { beforeAll, describe, expect, it } from "vitest";
import { getPurchaseOrder, getSettings, listPurchaseOrders, saveSettings } from "../../src/inventory";
import { forTenant, type Connect } from "../../src/db";
import { buildDatabase, migrationFiles, MARKER, ORG_A, ORG_B, ORG_DECOY, ORG_E, type TestDatabase } from "../../test/sql/harness";
import { realRoutes, runMatrix, type Route } from "../../test/sql/matrix";

let shared: TestDatabase;
let dedicated: TestDatabase;

/** What the Worker's router does, at the data layer: A and B use the shared database, E its own. */
const connectFor = (org: string): Connect => (org === ORG_E || org === ORG_DECOY ? dedicated.connect : shared.connect);
const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2]) => forTenant(connectFor(org), org, fn);

beforeAll(async () => {
  shared = await buildDatabase([ORG_A, ORG_B]);
  dedicated = await buildDatabase([ORG_E, ORG_DECOY]);
});

describe("one schema everywhere", () => {
  it("applies the same migrations to the shared and the dedicated database", async () => {
    const names = async (db: TestDatabase) => (await db.pg.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((r) => (r as { name: string }).name);
    expect(await names(shared)).toEqual(migrationFiles.map((f) => f.name).sort());
    expect(await names(dedicated)).toEqual(await names(shared));
  });

  it("gives both databases identical tables and columns", async () => {
    const shape = async (db: TestDatabase) =>
      (await db.pg.query("SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns WHERE table_schema IN ('public','staging') ORDER BY 1,2,3")).rows;
    expect(await shape(dedicated)).toEqual(await shape(shared));
  });
});

describe("the data matrix passes on BOTH tiers", () => {
  it("shared database (row-level security keeps A and B apart)", async () => {
    expect(await runMatrix(shared, realRoutes())).toEqual([]);
  });
  it("dedicated database (same guard inside: defence in depth)", async () => {
    expect(await runMatrix(dedicated, realRoutes())).toEqual([]);
  });
});

describe("physical separation", () => {
  const count = async (db: TestDatabase, org: string) => Number((await db.pg.query<{ n: number }>("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [org])).rows[0]?.n);

  it("keeps the enterprise company's rows out of the shared database, and the shared companies' out of its own", async () => {
    expect(await count(dedicated, ORG_E)).toBeGreaterThan(0);
    expect(await count(shared, ORG_E)).toBe(0);
    expect(await count(shared, ORG_A)).toBeGreaterThan(0);
    expect(await count(dedicated, ORG_A)).toBe(0);
    expect(await count(dedicated, ORG_B)).toBe(0);
  });
});

describe("trying to cross the line", () => {
  it("guessed purchase order numbers: another company's order and a missing order get the identical answer", async () => {
    const other = await as(ORG_A, (sql) => getPurchaseOrder(sql, 9001)); // exists only for B (same database)
    const missing = await as(ORG_A, (sql) => getPurchaseOrder(sql, 9002));
    expect(other).toBeNull();
    expect(missing).toBeNull();
    // Across databases too: the decoy's order is invisible to E.
    expect(await as(ORG_E, (sql) => getPurchaseOrder(sql, 9001))).toBeNull();
    // ...while each company's own 9001 is visible to itself.
    expect((await as(ORG_B, (sql) => getPurchaseOrder(sql, 9001)))?.order.po_id).toBe(9001);
  });

  it("a query with its WHERE clause removed still returns only the caller's rows", async () => {
    const noWhere: Route = { name: "all suppliers", run: (c, org) => forTenant(c, org, (sql) => sql("SELECT name, org_id FROM suppliers")) };
    for (const [db, self, other] of [[shared, ORG_A, ORG_B], [dedicated, ORG_E, ORG_DECOY]] as const) {
      const rows = (await noWhere.run(db.connect, self)) as { name: string; org_id: string }[];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.org_id === self)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(MARKER);
      expect(other).not.toBe(self);
    }
  });

  it("asking for the other company by name, while acting as yourself, finds nothing", async () => {
    const rows = await as(ORG_A, (sql) => sql("SELECT * FROM purchase_orders WHERE org_id = $1", [ORG_B]));
    expect(rows).toEqual([]);
    const listed = await as(ORG_A, (sql) => listPurchaseOrders(sql, { limit: 50 }));
    expect(JSON.stringify(listed)).not.toContain(MARKER);
  });

  it("a connection with no company set sees nothing, in either database", async () => {
    for (const db of [shared, dedicated]) {
      const conn = await db.connect();
      const rows = (await conn.query("SELECT (SELECT count(*) FROM purchase_orders)::int AS o, (SELECT count(*) FROM company_settings)::int AS s, (SELECT count(*) FROM tenants)::int AS t")).rows[0];
      await conn.end();
      expect(rows).toEqual({ o: 0, s: 0, t: 0 });
    }
  });
});

describe("settings and the tenant registry", () => {
  it("a company reads only its own settings, and saving them never touches another company's", async () => {
    const bBefore = await as(ORG_B, (sql) => getSettings(sql));
    expect(bBefore.currency).toBe("ZZB"); // planted by the harness
    await as(ORG_A, (sql) => saveSettings(sql, { currency: "PKR", approval_limit: 123 }));
    expect(await as(ORG_A, (sql) => getSettings(sql))).toEqual({ currency: "PKR", approval_limit: 123 });
    // B's settings are exactly as they were before A's save.
    expect(await as(ORG_B, (sql) => getSettings(sql))).toEqual(bBefore);
  });

  it("a company that never saved settings gets the defaults", async () => {
    const fresh = await buildDatabase([ORG_A, ORG_B]);
    expect(await forTenant(fresh.connect, "org_never_seeded_1", (sql) => getSettings(sql))).toEqual({ currency: "USD", approval_limit: 0 });
  });

  it("a partial update keeps the fields not mentioned", async () => {
    await as(ORG_A, (sql) => saveSettings(sql, { approval_limit: 700 }));
    expect(await as(ORG_A, (sql) => getSettings(sql))).toEqual({ currency: "PKR", approval_limit: 700 });
  });

  it("rejects values the database does not allow", async () => {
    for (const bad of [{ currency: "pkr" }, { approval_limit: -1 }]) {
      await expect(as(ORG_A, (sql) => saveSettings(sql, bad))).rejects.toThrow();
    }
  });

  it("settings cannot be moved to another company, and another company's row cannot be written", async () => {
    await expect(as(ORG_A, (sql) => sql("UPDATE company_settings SET org_id = $1", [ORG_B]))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("INSERT INTO company_settings (org_id, currency) VALUES ($1, 'USD')", [ORG_B]))).rejects.toThrow(/row-level security/);
  });

  it("the registry shows a company only its own row, and the Worker's role cannot change it", async () => {
    expect(await as(ORG_A, (sql) => sql("SELECT * FROM tenants"))).toEqual([]); // A has no row: shared tier
    const own = await as(ORG_B, (sql) => sql("SELECT tier FROM tenants"));
    expect(own).toEqual([{ tier: "enterprise" }]); // and sees nothing of anyone else's
    for (const statement of [
      "INSERT INTO tenants (org_id, tier) VALUES (current_setting('app.tenant_id', true), 'shared')",
      "UPDATE tenants SET tier = 'shared'",
      "DELETE FROM tenants",
    ]) {
      await expect(as(ORG_B, (sql) => sql(statement))).rejects.toThrow(/permission denied/);
    }
  });

  it("an enterprise row must name its database, and a shared one must not", async () => {
    await expect(shared.pg.exec("INSERT INTO tenants (org_id, tier) VALUES ('org_bad_one_1', 'enterprise')")).rejects.toThrow();
    await expect(shared.pg.exec("INSERT INTO tenants (org_id, tier, db_binding) VALUES ('org_bad_two_2', 'shared', 'HYPERDRIVE_ENTERPRISE')")).rejects.toThrow();
  });
});

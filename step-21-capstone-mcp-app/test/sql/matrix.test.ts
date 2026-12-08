import { describe, expect, it } from "vitest";
import { buildDatabase, MARKER, ORG_A, ORG_B } from "./harness";
import { realRoutes, runMatrix, type Route } from "./matrix";
import { forTenant } from "../../src/db";

// Each planted bug is a mistake a real team makes. The matrix must catch every one; then
// a clean database must pass. A matrix that passes on a broken system proves nothing.
describe("data matrix", () => {
  it("passes on the real schema and routes: nothing of company B reaches company A", async () => {
    const db = await buildDatabase();
    const findings = await runMatrix(db, realRoutes());
    expect(findings).toEqual([]);
  });

  it("PLANTED BUG 1: a new table with no policy, read by a tool with no WHERE clause", async () => {
    const db = await buildDatabase();
    await db.pg.exec(`
      CREATE TABLE customer_notes (org_id text NOT NULL, note text NOT NULL);
      INSERT INTO customer_notes VALUES ('${ORG_A}', 'a note'), ('${ORG_B}', '${MARKER}note');
      GRANT SELECT ON customer_notes TO stockroom_connector;`);
    const noWhere: Route = {
      name: "list_notes (no WHERE clause)",
      run: (connect, org) => forTenant(connect, org, async (sql) => sql("SELECT note FROM customer_notes")),
    };
    const findings = await runMatrix(db, [...realRoutes(), noWhere]);
    expect(findings).toContain("public.customer_notes: row-level security is not enabled");
    expect(findings).toContain("public.customer_notes: company A can read another company's rows");
    expect(findings).toContain("route list_notes (no WHERE clause) returned company B's data to company A");
  });

  it("PLANTED BUG 2: a write policy with no real WITH CHECK lets A write rows for B", async () => {
    const db = await buildDatabase();
    // The read policy is right, but inserts are only checked with `true`.
    await db.pg.exec(`
      DROP POLICY tenant_isolation ON purchase_orders;
      CREATE POLICY tenant_read ON purchase_orders FOR SELECT USING (org_id = current_setting('app.tenant_id', true));
      CREATE POLICY tenant_write ON purchase_orders FOR INSERT WITH CHECK (true);`);
    const findings = await runMatrix(db, realRoutes());
    expect(findings).toContain("public.purchase_orders: policy has no WITH CHECK on app.tenant_id");
    expect(findings).toContain("public.purchase_orders: company A could write a row for company B");
  });

  it("PLANTED BUG 3: a query outside forTenant sets the company for the whole connection", async () => {
    const db = await buildDatabase();
    const outside: Route = {
      name: "quick_lookup (outside forTenant)",
      run: async (connect, org) => {
        const conn = await connect();
        try {
          // Session-level (false): it survives the request on the pooled connection.
          await conn.query("SELECT set_config('app.tenant_id', $1, false)", [org]);
          return (await conn.query("SELECT count(*)::int AS n FROM suppliers")).rows;
        } finally {
          await conn.end();
        }
      },
    };
    const findings = await runMatrix(db, [...realRoutes(), outside]);
    expect(findings.some((f) => f.includes("are visible when no company is set"))).toBe(true);
  });

  it("also catches the other classic mistakes: SECURITY DEFINER, a plain view, BYPASSRLS, TRUNCATE", async () => {
    const db = await buildDatabase();
    await db.pg.exec(`
      CREATE FUNCTION all_suppliers() RETURNS SETOF suppliers LANGUAGE sql SECURITY DEFINER AS 'SELECT * FROM suppliers';
      CREATE VIEW supplier_names AS SELECT org_id, name FROM suppliers;
      GRANT SELECT ON supplier_names TO stockroom_connector;
      GRANT TRUNCATE ON products TO stockroom_connector;
      ALTER ROLE stockroom_connector BYPASSRLS;`);
    const findings = await runMatrix(db, realRoutes());
    expect(findings).toContain("function all_suppliers is SECURITY DEFINER and skips row-level security");
    expect(findings).toContain("public.supplier_names: a view that is not security_invoker runs as its owner and skips row-level security");
    expect(findings).toContain("public.products: connector role holds TRUNCATE");
    expect(findings).toContain("connector role has BYPASSRLS");
  });
});

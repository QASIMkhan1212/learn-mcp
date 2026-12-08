// The data matrix (book lesson 19.12): act as company A against EVERY table and EVERY
// route, and report anything that shows or accepts company B's data. It discovers the
// tables from the catalog, so a table added later is tested without editing this file.
// It returns a list of findings: an empty list means nothing leaked.
import { forTenant, type Connect } from "../../src/db";
import { addProduct, addSupplier, approvePurchaseOrder, cancelPurchaseOrder, createPurchaseOrder, dashboard, getProduct, getPurchaseOrder, getSettings, listProducts, listPurchaseOrders, listSuppliers, receivePurchaseOrder, recordMovement, reorderSuggestions, saveSettings } from "../../src/inventory";
import { readPlan } from "../../src/billing";
import { MARKER, type TestDatabase } from "./harness";

export interface Route {
  name: string;
  /** Runs the route the way a tool would, as the given company. */
  run: (connect: Connect, org: string) => Promise<unknown>;
}

const asTenant = <T>(connect: Connect, org: string, fn: Parameters<typeof forTenant<T>>[2]) => forTenant(connect, org, fn);

/** The routes the Worker's tools use, as real code against the real database. */
export function realRoutes(): Route[] {
  const routes: Route[] = [];
  const R = (name: string, run: (sql: Parameters<typeof forTenant<unknown>>[2] extends (s: infer S) => unknown ? S : never) => Promise<unknown>) => routes.push({ name, run: (c, org) => asTenant(c, org, run) });
  R("list_products", (sql) => listProducts(sql, { limit: 50 }));
  R("list_products:filtered", (sql) => listProducts(sql, { limit: 5, q: "rice", supplier_id: 1, low_stock_only: true }));
  R("get_product", (sql) => getProduct(sql, 1));
  R("list_suppliers", (sql) => listSuppliers(sql));
  R("list_purchase_orders", (sql) => listPurchaseOrders(sql, { limit: 50 }));
  R("get_purchase_order", (sql) => getPurchaseOrder(sql, 9001));
  R("show_reorder_form", (sql) => reorderSuggestions(sql));
  R("show_inventory_dashboard", (sql) => dashboard(sql, 90));
  R("get_company_settings", (sql) => getSettings(sql));
  R("update_company_settings", (sql) => saveSettings(sql, { approval_limit: 5 }));
  R("get_my_plan", (sql) => readPlan(sql));
  R("router:tier", (sql) => sql("SELECT tier, db_binding FROM tenants"));
  R("add_supplier", (sql) => addSupplier(sql, { name: "Matrix supplier", email: "m@example.com", lead_time_days: 1, payment_terms: "Net 30", note: "" }));
  R("add_product", (sql) => addProduct(sql, { sku: "MATRIX-1", name: "Matrix product", supplier_id: 1, unit_cost: 1, reorder_point: 1, reorder_qty: 1, note: "" }));
  R("record_stock_movement", (sql) => recordMovement(sql, { product_id: 1, quantity_change: 1, reason: "adjustment", note: "matrix", user: "matrix-user" }));
  R("create_purchase_order", (sql) => createPurchaseOrder(sql, { supplier_id: 1, note: "matrix", lines: [{ product_id: 1, quantity: 1 }], user: "matrix-user" }));
  // Acting as A, B's purchase order 9001 must be invisible to every state change.
  R("approve_purchase_order:other", (sql) => approvePurchaseOrder(sql, { po_id: 9001, user: "matrix-user", manager: true }));
  R("cancel_purchase_order:other", (sql) => cancelPurchaseOrder(sql, 9001));
  R("receive_purchase_order:other", (sql) => receivePurchaseOrder(sql, { po_id: 9001, user: "matrix-user" }));
  return routes;
}

interface Relation {
  rel: string;
  kind: string;
  rls: boolean;
  forced: boolean;
  options: string[] | null;
  hasOrgId: boolean;
}

// The company acts as itself and pretends to write rows that belong to the other company.
const forgedInserts = (other: string, sid: number, pid: number): Record<string, string> => ({
  "public.suppliers": `INSERT INTO suppliers (org_id, name, email, lead_time_days) VALUES ('${other}', 'forged', 'f@example.com', 1)`,
  "public.products": `INSERT INTO products (org_id, sku, name, supplier_id, unit_cost, reorder_point, reorder_qty) VALUES ('${other}', 'FORGED', 'forged', ${sid}, 1, 1, 1)`,
  "public.stock_movements": `INSERT INTO stock_movements (org_id, product_id, quantity_change, reason, created_by) VALUES ('${other}', ${pid}, 1, 'adjustment', 'forger')`,
  "public.purchase_orders": `INSERT INTO purchase_orders (org_id, supplier_id, created_by) VALUES ('${other}', ${sid}, 'forger')`,
  "public.purchase_order_lines": `INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ('${other}', 9001, 99, ${pid}, 1, 1)`,
  "public.company_settings": `INSERT INTO company_settings (org_id, currency) VALUES ('${other}', 'USD') ON CONFLICT (org_id) DO UPDATE SET currency = 'USD'`,
  "public.company_billing": `INSERT INTO company_billing (org_id, plan) VALUES ('${other}', 'team') ON CONFLICT (org_id) DO UPDATE SET plan = 'team'`,
  "public.billing_refs": `INSERT INTO billing_refs (ref, org_id, kind, plan) VALUES ('cs_forged', '${other}', 'checkout_session', 'team')`,
  "public.stripe_events": `INSERT INTO stripe_events (org_id, event_id, type, applied, created) VALUES ('${other}', 'evt_forged', 'x', true, 1)`,
});

/** Reference data: no company, no tenant data. The only table allowed without org_id, and the connector may only read it. */
export const REFERENCE_TABLES = ["public.plans"];

class Accepted extends Error {}

export async function runMatrix(db: TestDatabase, routes: Route[]): Promise<string[]> {
  const findings: string[] = [];
  const { pg, connect, self: ORG_A, other: ORG_B } = db;
  const q = async (text: string, params: unknown[] = []) => (await pg.query<Record<string, unknown>>(text, params)).rows;
  // Company B's own ids (identity columns count across companies, so they are not 1): the forged rows must point at real rows of B.
  const ids = (await q("SELECT (SELECT min(supplier_id) FROM suppliers WHERE org_id = $1) AS sid, (SELECT min(product_id) FROM products WHERE org_id = $1) AS pid", [ORG_B]))[0] ?? {};
  const FORGED_INSERTS = forgedInserts(ORG_B, Number(ids.sid), Number(ids.pid));

  // 1. The role itself.
  const role = (await q("SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = 'stockroom_connector'"))[0];
  if (!role) findings.push("role stockroom_connector does not exist");
  else {
    if (role.rolbypassrls) findings.push("connector role has BYPASSRLS");
    if (role.rolsuper) findings.push("connector role is a superuser");
    if (role.rolcreatedb || role.rolcreaterole) findings.push("connector role can create databases or roles");
  }

  // 2. Every table, view and materialized view, found in the catalog.
  const relations: Relation[] = (
    await q(`SELECT n.nspname || '.' || c.relname AS rel, c.relkind::text AS kind, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
                    c.reloptions AS options,
                    EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped) AS has_org
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relname <> 'schema_migrations'
              ORDER BY 1`)
  ).map((r) => ({ rel: String(r.rel), kind: String(r.kind), rls: Boolean(r.rls), forced: Boolean(r.forced), options: (r.options as string[] | null) ?? null, hasOrgId: Boolean(r.has_org) }));
  const policies = await q("SELECT schemaname || '.' || tablename AS rel, qual, with_check FROM pg_policies WHERE schemaname IN ('public', 'staging')");

  // 3. Routes: run every one as B, then as A. B goes first on purpose: if a route leaves
  //    B's company on the pooled connection, the checks below will notice.
  for (const route of routes) {
    for (const org of [ORG_B, ORG_A]) {
      let result: unknown;
      try {
        result = await route.run(connect, org);
      } catch (error) {
        findings.push(`route ${route.name} failed as ${org}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const leaked = org === ORG_A && JSON.stringify(result).includes(MARKER);
      if (leaked) findings.push(`route ${route.name} returned company B's data to company A`);
    }
    // Even a route that asks for B by name, while acting as A, must see nothing of B.
  }
  // Asking for B's data by name while acting as A: B's purchase order must not exist for A.
  const asked = await asTenant(connect, ORG_A, (sql) => getPurchaseOrder(sql, 9001));
  if (asked !== null) findings.push("company A could read company B's purchase order 9001 by its number");

  for (const r of relations) {
    const reference = REFERENCE_TABLES.includes(r.rel);
    if (reference) {
      for (const right of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
        if ((await q("SELECT has_table_privilege('stockroom_connector', $1, $2) AS ok", [r.rel, right]))[0]?.ok) findings.push(`${r.rel}: reference table is writable (${right})`);
      }
      continue;
    }
    if (!r.hasOrgId) findings.push(`${r.rel}: has no org_id column`);
    if (r.kind === "m") findings.push(`${r.rel}: a materialized view ignores row-level security`);
    if (r.kind === "v" && !r.options?.includes("security_invoker=true")) findings.push(`${r.rel}: a view that is not security_invoker runs as its owner and skips row-level security`);
    if (r.kind === "r" || r.kind === "p") {
      if (!r.rls) findings.push(`${r.rel}: row-level security is not enabled`);
      else if (!r.forced) findings.push(`${r.rel}: row-level security is not forced`);
      const own = policies.filter((p) => p.rel === r.rel);
      if (own.length === 0) findings.push(`${r.rel}: no policy`);
      for (const p of own) {
        if (!String(p.qual ?? "").includes("app.tenant_id")) findings.push(`${r.rel}: policy has no USING on app.tenant_id`);
        if (!String(p.with_check ?? "").includes("app.tenant_id")) findings.push(`${r.rel}: policy has no WITH CHECK on app.tenant_id`);
      }
    }

    // A reads everything: only A's rows may appear.
    if (r.hasOrgId) {
      const seen = await asTenant(connect, ORG_A, (sql) => sql(`SELECT DISTINCT org_id FROM ${r.rel}`));
      if (seen.some((row) => row.org_id !== ORG_A)) findings.push(`${r.rel}: company A can read another company's rows`);
    }

    // A forges a write for B.
    const forged = FORGED_INSERTS[r.rel];
    if (forged) {
      const outcome = await asTenant(connect, ORG_A, async (sql) => {
        await sql(forged);
        throw new Accepted(); // roll back, so the test data stays clean
      }).catch((error: unknown) => error);
      if (outcome instanceof Accepted) findings.push(`${r.rel}: company A could write a row for company B`);
    }

    // Rights the connector must never hold. TRUNCATE ignores row-level security.
    // No table allows DELETE: movements and orders are history, and a purchase order is cancelled, never removed.
    for (const right of ["TRUNCATE", "UPDATE", "DELETE"]) {
      const has = (await q("SELECT has_table_privilege('stockroom_connector', $1, $2) AS ok", [r.rel, right]))[0]?.ok;
      if (has) findings.push(`${r.rel}: connector role holds ${right}`);
    }
    // Column-level UPDATE is allowed on exactly three tables (settings, purchase orders and billing), and never on org_id.
    const anyColumn = (await q("SELECT has_any_column_privilege('stockroom_connector', $1, 'UPDATE') AS ok", [r.rel]))[0]?.ok;
    if (anyColumn && !["public.company_settings", "public.purchase_orders", "public.company_billing"].includes(r.rel)) findings.push(`${r.rel}: connector role can update some column`);
    if (r.hasOrgId && (await q("SELECT has_column_privilege('stockroom_connector', $1, 'org_id', 'UPDATE') AS ok", [r.rel]))[0]?.ok) {
      findings.push(`${r.rel}: connector role can change org_id`);
    }
  }

  // 4. Functions that run with their owner's rights skip row-level security.
  const definers = await q(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'staging') AND p.prosecdef`);
  for (const d of definers) findings.push(`function ${String(d.proname)} is SECURITY DEFINER and skips row-level security`);

  // 5. After all that traffic, a connection with NO company set must see nothing.
  //    (Catches a company left behind on a pooled connection, lesson 19.9.)
  const conn = await connect();
  try {
    for (const r of relations.filter((x) => x.hasOrgId)) {
      const rows = (await conn.query(`SELECT count(*)::int AS n FROM ${r.rel}`)).rows;
      if (Number(rows[0]?.n) > 0) findings.push(`${r.rel}: ${rows[0]?.n} row(s) are visible when no company is set`);
    }
  } finally {
    await conn.end();
  }
  return findings;
}

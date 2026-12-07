// The data matrix (book lesson 19.12): act as company A against EVERY table and EVERY
// route, and report anything that shows or accepts company B's data. It discovers the
// tables from the catalog, so a table added later is tested without editing this file.
// It returns a list of findings: an empty list means nothing leaked.
import { forTenant, type Connect } from "../../src/db";
import { getReport } from "../../src/reports";
import { listImports } from "../../src/imports";
import { encodeCursor, EVENT_NAMES, headCursor, pollEvents, recentEvents, recordEvent, recordOrderEvents } from "../../src/events";
import { getPlaybook, savePlaybook } from "../../src/playbook";
import { createOrder, formOptions, getOrder, getSettings, listOrders, saveSettings, salesSummary, SUMMARY_GROUPS } from "../../src/data";
import { testEmbedder } from "../../src/embed";
import { replaceDocument, searchPassages, searchProducts } from "../../src/search";
import { ANOMALY_QUERIES, FLAT_QUESTIONS, FLAT_QUESTION_NAMES, QUESTIONS, QUESTION_NAMES } from "../../src/queries";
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
  for (const name of QUESTION_NAMES) {
    routes.push({ name: `answer_business_question:${name}`, run: (c, org) => asTenant(c, org, (sql) => sql(QUESTIONS[name].sql, QUESTIONS[name].takesLimit ? [org, 10] : [org])) });
  }
  for (const name of FLAT_QUESTION_NAMES) {
    routes.push({ name: `compare_designs:${name}`, run: (c, org) => asTenant(c, org, (sql) => sql(FLAT_QUESTIONS[name], QUESTIONS[name].takesLimit ? [org, 10] : [org])) });
  }
  for (const [name, text] of Object.entries(ANOMALY_QUERIES)) {
    routes.push({ name: `compare_designs:anomaly:${name}`, run: (c, org) => asTenant(c, org, (sql) => sql(text, [org])) });
  }
  routes.push({ name: "list_orders", run: (c, org) => asTenant(c, org, (sql) => listOrders(sql, { limit: 50 })) });
  routes.push({ name: "list_orders:filtered", run: (c, org) => asTenant(c, org, (sql) => listOrders(sql, { limit: 5, customer_id: 1, product_id: 1, from: "2020-01-01", to: "2030-01-01" })) });
  for (const group_by of SUMMARY_GROUPS) {
    routes.push({ name: `get_sales_summary:${group_by}`, run: (c, org) => asTenant(c, org, (sql) => salesSummary(sql, { group_by, limit: 50 })) });
  }
  routes.push({ name: "show_order_form", run: (c, org) => asTenant(c, org, (sql) => formOptions(sql)) });
  routes.push({ name: "get_order", run: (c, org) => asTenant(c, org, (sql) => getOrder(sql, 1)) });
  routes.push({ name: "router:tier", run: (c, org) => asTenant(c, org, (sql) => sql("SELECT tier, db_binding FROM tenants")) });
  routes.push({ name: "get_company_settings", run: (c, org) => asTenant(c, org, (sql) => getSettings(sql)) });
  routes.push({ name: "update_company_settings", run: (c, org) => asTenant(c, org, (sql) => saveSettings(sql, { sales_threshold: 5 })) });
  routes.push({ name: "get_company_playbook", run: (c, org) => asTenant(c, org, (sql) => getPlaybook(sql)) });
  routes.push({ name: "update_company_playbook", run: (c, org) => asTenant(c, org, (sql) => savePlaybook(sql, { product_terms: ["matrix term"] }, "matrix-user")) });
  // Search by meaning: embedded with the offline test embedder, run as each company in turn.
  const embedQuestion = async (text: string) => (await testEmbedder()([text]))[0] ?? [];
  routes.push({ name: "search_sales_policy", run: async (c, org) => asTenant(c, org, async (sql) => searchPassages(sql, await embedQuestion("discount approval returns credit"), 50)) });
  routes.push({ name: "find_products", run: async (c, org) => asTenant(c, org, async (sql) => searchProducts(sql, await embedQuestion("rice tea sugar light"), 50)) });
  routes.push({
    name: "add_policy_document",
    run: async (c, org) => {
      const embedding = await embedQuestion("a new rule");
      return asTenant(c, org, (sql) => replaceDocument(sql, { document_id: "matrix-doc", title: "Matrix document" }, [{ line: 1, content: "a new rule", embedding }]));
    },
  });
  routes.push({ name: "get_import_status", run: (c, org) => asTenant(c, org, (sql) => listImports(sql, "someone")) });
  routes.push({ name: "get_report_status", run: (c, org) => asTenant(c, org, (sql) => getReport(sql, "00000000-0000-4000-8000-0000000000bb", "someone", true)) });
  routes.push({ name: "events:poll", run: (c, org) => asTenant(c, org, (sql) => pollEvents(sql, { name: "order.created", cursor: encodeCursor(0), maxAgeMs: 10 * 365 * 24 * 3600 * 1000, maxEvents: 50 })) });
  routes.push({ name: "events:recent", run: (c, org) => asTenant(c, org, (sql) => recentEvents(sql, { names: EVENT_NAMES, limit: 50 })) });
  routes.push({ name: "events:head", run: (c, org) => asTenant(c, org, (sql) => headCursor(sql)) });
  routes.push({ name: "events:record", run: (c, org) => asTenant(c, org, (sql) => recordEvent(sql, "evt_matrix", "order.created", { orderId: 1 })) });
  routes.push({ name: "events:order_events", run: (c, org) => asTenant(c, org, async (sql) => recordOrderEvents(sql, { order: { order_id: 99, ordered_at: "2026-12-01", customer_id: 1, customer: "Matrix" }, lines: [{ line_total: 10 }] }, 1)) });
  routes.push({ name: "create_order", run: (c, org) => asTenant(c, org, (sql) => createOrder(sql, { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] }, "2026-12-01")) });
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
const forgedInserts = (other: string): Record<string, string> => ({
  "public.orders": `INSERT INTO orders (org_id, order_id, customer_id, ordered_at) VALUES ('${other}', 9999, 1, '2026-12-01')`,
  "public.order_items": `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('${other}', 1, 99, 1, 1, 1)`,
  "public.policy_documents": `INSERT INTO policy_documents (org_id, document_id, title) VALUES ('${other}', 'forged-doc', 'forged')`,
  "public.policy_passages": `INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ('${other}', 'discount-policy', 99, 'forged rule', array_fill(0::real, ARRAY[1024])::vector)`,
  "public.company_settings": `INSERT INTO company_settings (org_id, currency) VALUES ('${other}', 'USD') ON CONFLICT (org_id) DO UPDATE SET currency = 'USD'`,
  "public.imports": `INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ('${other}', gen_random_uuid(), 'forger', 1)`,
  "public.import_rows": `INSERT INTO import_rows (org_id, import_id, row_no, status, reason) VALUES ('${other}', '00000000-0000-4000-8000-00000000000b', 99, 'failed', 'forged')`,
  "public.sales_reports": `INSERT INTO sales_reports (org_id, report_id, requested_by, year) VALUES ('${other}', gen_random_uuid(), 'forger', 2026)`,
  "public.events": `INSERT INTO events (org_id, event_id, name, data) VALUES ('${other}', 'forged', 'order.created', '{}')`,
  "public.company_billing": `INSERT INTO company_billing (org_id, plan) VALUES ('${other}', 'team') ON CONFLICT (org_id) DO UPDATE SET plan = 'team'`,
  "public.billing_refs": `INSERT INTO billing_refs (ref, org_id, kind, plan) VALUES ('cs_forged', '${other}', 'checkout_session', 'team')`,
  "public.stripe_events": `INSERT INTO stripe_events (org_id, event_id, type, applied, created) VALUES ('${other}', 'evt_forged', 'x', true, 1)`,
  "public.company_playbook": `INSERT INTO company_playbook (org_id, product_terms) VALUES ('${other}', ARRAY['forged']) ON CONFLICT (org_id) DO UPDATE SET product_terms = ARRAY['forged']`,
});

/** Reference data: no company, no tenant data. The only table allowed without org_id, and the connector may only read it. */
export const REFERENCE_TABLES = ["public.plans"];

class Accepted extends Error {}

export async function runMatrix(db: TestDatabase, routes: Route[]): Promise<string[]> {
  const findings: string[] = [];
  const { pg, connect, self: ORG_A, other: ORG_B } = db;
  const FORGED_INSERTS = forgedInserts(ORG_B);
  const q = async (text: string, params: unknown[] = []) => (await pg.query<Record<string, unknown>>(text, params)).rows;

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
  for (const name of QUESTION_NAMES) {
    const out = await asTenant(connect, ORG_A, (sql) => sql(QUESTIONS[name].sql, QUESTIONS[name].takesLimit ? [ORG_B, 10] : [ORG_B]));
    // A total such as an average still comes back as one row of NULLs or zeros; only real values count.
    const real = out.filter((row) => Object.values(row).some((v) => v !== null && v !== 0));
    if (real.length > 0) findings.push(`question ${name}: asking for company B while acting as A returned ${real.length} row(s)`);
  }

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
    // The only table-level DELETE: policy documents, which admins replace (add_policy_document).
    const mayDelete = ["public.policy_documents", "public.policy_passages"].includes(r.rel);
    for (const right of ["TRUNCATE", "UPDATE", "DELETE"]) {
      if (right === "DELETE" && mayDelete) continue;
      const has = (await q("SELECT has_table_privilege('stockroom_connector', $1, $2) AS ok", [r.rel, right]))[0]?.ok;
      if (has) findings.push(`${r.rel}: connector role holds ${right}`);
    }
    // Column-level UPDATE is allowed on exactly five tables (settings, playbook, imports, reports and billing), and never on org_id.
    const anyColumn = (await q("SELECT has_any_column_privilege('stockroom_connector', $1, 'UPDATE') AS ok", [r.rel]))[0]?.ok;
    if (anyColumn && !["public.company_settings", "public.company_playbook", "public.imports", "public.sales_reports", "public.company_billing"].includes(r.rel)) findings.push(`${r.rel}: connector role can update some column`);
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

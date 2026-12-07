// A stand-in for Neon, so the Worker tests need no real database. It records every
// query the tools run, so tests can check WHICH company each query was scoped to.
// (SQL correctness is tested separately, on a real Postgres, in test/sql.)
import type { Row } from "../../src/db";

export interface RecordedCall {
  text: string;
  params: readonly unknown[];
  /** Which database the connection pointed at: "shared" or "enterprise". */
  database: string;
  /** The company the transaction had set (from set_config), if any. */
  org: string | null;
}

/** One stand-in connection. Remembers the company set for the current transaction. */
export interface Session {
  database: string;
  org: string | null;
}

/** Tier answers and saved settings the tests can control. */
export const tiers = new Map<string, { tier: "shared" | "enterprise"; db_binding: string | null }>();
export const savedSettings = new Map<string, { currency: string; fiscal_year_start_month: number; sales_threshold: number }>();
/** Saved playbooks (step 10), one per company, so tests can check that a company only ever sees its own. */
export type StubPlaybook = {
  monthly_revenue_target: number | null;
  product_terms: string[];
  sign_off_steps: string[];
  version: number;
};
export const savedPlaybooks = new Map<string, StubPlaybook>();
/** Miniflare gives each Hyperdrive binding its own host name, so compare with the binding's own string. */
export const databaseOf = (connectionString: string, enterpriseString: string) => (connectionString === enterpriseString ? "enterprise" : "shared");

/** Business queries only (what the tools ran inside the transaction). */
export const calls: RecordedCall[] = [];
/** Everything, in order, including BEGIN, set_config and COMMIT. */
export const wire: RecordedCall[] = [];
/** Tier lookups made by the tenant router (the registry), kept apart from the tools' own queries. */
export const registry: RecordedCall[] = [];
export let failNext = false;
export const setFailNext = (value: boolean) => {
  failNext = value;
};

/** Five orders, newest first: enough to test paging with a limit of 2. */
const ORDERS: Row[] = [5, 4, 3, 2, 1].map((n) => ({ order_id: n, ordered_at: `2026-11-0${n}`, customer_id: 1, customer: "Ada", city: "Karachi", lines: 1, units: 2, total: 20 }));

/** Canned answers, picked by looking at the SQL text. */
/** What the vector searches return. Tests change `similarities` to move hits above or below the threshold. */
export const searchStub = {
  similarities: [0.82, 0.61, 0.31],
  /** Pretend the document already exists (so add_policy_document reports "replaced"). */
  documentExists: false,
};
const PASSAGES = [
  { document_id: "discount-policy", title: "Discount policy", line: 4, content: "A discount above 15% needs written approval from the sales manager before the quote is sent." },
  { document_id: "discount-policy", title: "Discount policy", line: 3, content: "New customers may receive a one-time welcome discount of 5% on their first order." },
  { document_id: "returns-policy", title: "Returns policy", line: 3, content: "Unopened items can be returned within 14 days of delivery for a full refund." },
];
const PRODUCTS = [
  { product_id: 10, name: "LED Bulb 12W", category: "Electrical", description: "Energy saving LED light bulb.", list_price: 350 },
  { product_id: 7, name: "Extension Cord 5m", category: "Electrical", description: "Five metre extension cable.", list_price: 1150 },
];

/** What the import queries find (step 12). Tests set `row` to pretend an import exists. */
export const importStub: {
  row: null | { import_id: string; status: string; started_by: string; total_rows: number; rows_done: number; rows_failed: number; note: string | null; started_at: string };
  seen: number[];
  examples: { row_no: number; reason: string }[];
  summary: { reason: string; rows: number }[];
} = { row: null, seen: [], examples: [], summary: [] };

/** The sales report record (step 13): tests set `row` to pretend a run exists; the Workflow's writes are recorded in `calls`. */
export const reportStub: { row: null | Record<string, unknown> } = { row: null };

/** The events table (step 15), one list for every company; reads keep only the rows of the company the transaction set. */
export interface StubEvent { org: string; seq: number; event_id: string; name: string; occurred_at: string; data: unknown }
/** Billing (step 20). Companies not listed are on the `team` plan, so every earlier test runs unchanged; a test sets one to free or pro. */
export const PLAN_ROWS = { free: { plan: "free", monthly_calls: 200, background: false }, pro: { plan: "pro", monthly_calls: 5000, background: true }, team: { plan: "team", monthly_calls: 50000, background: true } } as const;
export const billingStub: { plans: Map<string, keyof typeof PLAN_ROWS | "none"> ; status: string; failPlan: boolean } = { plans: new Map(), status: "active", failPlan: false };
export const eventStub: { rows: StubEvent[]; monthTotal: number } = { rows: [], monthTotal: 0 };

/** What the dashboard queries find (step 19). Tests set `months` (revenue by month) and `reports`. */
export const dashboardStub: { months: { month: string; revenue: number; orders: number }[]; reports: Row[] } = { months: [{ month: "2026-01", revenue: 90, orders: 2 }], reports: [] };

function eventAnswer(text: string, params: readonly unknown[], session: Session): Row[] | null {
  const org = session.org ?? "";
  const mine = () => eventStub.rows.filter((r) => r.org === org);
  const out = (r: StubEvent): Row => ({ seq: String(r.seq), event_id: r.event_id, name: r.name, occurred_at: r.occurred_at, data: r.data });
  if (text.includes("AS customers") && text.includes("AS units") && text.includes("FROM orders o JOIN order_items i")) return [{ revenue: 500, orders: 5, units: 20, customers: 3 }];
  if (text.includes("GROUP BY 1 ORDER BY 1") && text.includes("to_char(o.ordered_at")) return dashboardStub.months;
  if (text.includes("FROM sales_reports WHERE requested_by = $1 OR $2::boolean")) return dashboardStub.reports;
  if (text.includes("FROM plans p LEFT JOIN company_billing")) {
    if (billingStub.failPlan) throw Object.assign(new Error("plans unavailable"), { code: "08006" });
    const chosen = billingStub.plans.get(session.org ?? "") ?? "team";
    return [{ ...PLAN_ROWS[chosen === "none" ? "free" : chosen], status: chosen === "none" ? "none" : billingStub.status }];
  }
  if (text.includes("INSERT INTO billing_refs")) return [];
  if (text.includes("INSERT INTO events")) {
    if (mine().some((r) => r.event_id === params[0])) return [];
    eventStub.rows.push({ org, seq: eventStub.rows.length + 1, event_id: String(params[0]), name: String(params[1]), occurred_at: String(params[2]), data: JSON.parse(String(params[3])) });
    return [{ event_id: params[0] }];
  }
  if (text.includes("coalesce(max(seq)")) return [{ head: String(Math.max(0, ...mine().map((r) => r.seq))) }];
  if (text.includes("JOIN order_items i") && text.includes("interval '1 month'")) return [{ total: eventStub.monthTotal }];
  if (text.includes("FROM events WHERE event_id")) return mine().filter((r) => r.event_id === params[0]).map(out);
  if (text.includes("count(*)::int AS n FROM events")) return [{ n: mine().filter((r) => r.name === params[0] && r.seq > Number(params[1]) && r.occurred_at < String(params[2])).length }];
  if (text.includes("FROM events WHERE name = $1 AND seq > $2")) return mine().filter((r) => r.name === params[0] && r.seq > Number(params[1]) && r.occurred_at >= String(params[2])).sort((a, b) => a.seq - b.seq).slice(0, Number(params[3])).map(out);
  if (text.includes("FROM events WHERE name = ANY($1::text[]) AND seq >")) return mine().filter((r) => (params[0] as string[]).includes(r.name) && r.seq > Number(params[1])).sort((a, b) => a.seq - b.seq).slice(0, Number(params[2])).map(out);
  if (text.includes("FROM events WHERE name = ANY($1::text[]) ORDER BY seq DESC")) return mine().filter((r) => (params[0] as string[]).includes(r.name)).sort((a, b) => b.seq - a.seq).slice(0, Number(params[1])).map(out);
  return null;
}

function answer(text: string, params: readonly unknown[], session: Session): Row[] {
  const events = eventAnswer(text, params, session);
  if (events) return events;
  // Names and prices the draft is shown with (step 11).
  if (text.startsWith("SELECT name FROM customers WHERE customer_id")) return [{ name: "Ada Traders" }];
  if (text.includes("SELECT product_id, name, list_price") && text.includes("ANY($1::int[])")) return [{ product_id: 1, name: "Rice 5kg", list_price: 12.5 }, { product_id: 2, name: "Tea 1kg", list_price: 9 }];
  // The order form's pick lists (step 9).
  if (text.includes("FROM customers ORDER BY name")) return [{ customer_id: 1, name: "Ada Traders", city: "Karachi" }, { customer_id: 2, name: "Bright Mart", city: "Lahore" }];
  if (text.includes("FROM products ORDER BY name")) return [{ product_id: 1, name: "Rice 5kg", list_price: 12.5 }, { product_id: 2, name: "Tea 1kg", list_price: 9 }];
  if (text.includes("FROM policy_passages p")) {
    return PASSAGES.slice(0, Number(params[1])).map((p, i) => ({ ...p, similarity: searchStub.similarities[i] ?? 0 }));
  }
  if (text.includes("FROM products p") && text.includes("embedding IS NOT NULL")) {
    return PRODUCTS.slice(0, Number(params[1])).map((p, i) => ({ ...p, similarity: searchStub.similarities[i] ?? 0 }));
  }
  if (text.includes("FROM policy_documents WHERE document_id")) return searchStub.documentExists ? [{ x: 1 }] : [];
  if (text.includes("FROM imports WHERE import_id = $1::uuid FOR UPDATE")) return importStub.row ? [{ status: importStub.row.status, started_by: importStub.row.started_by }] : [];
  if (text.includes("FROM import_rows WHERE import_id = $1::uuid AND row_no = ANY")) return importStub.seen.map((row_no) => ({ row_no }));
  if (text.includes("FROM import_rows") && text.includes("GROUP BY reason")) return importStub.summary;
  if (text.includes("FROM import_rows") && text.includes("ORDER BY row_no")) return importStub.examples;
  if (text.includes("FROM imports WHERE import_id = $1::uuid AND started_by = $2")) return importStub.row && importStub.row.started_by === params[1] && importStub.row.import_id === params[0] ? [importStub.row] : [];
  if (text.includes("FROM imports WHERE started_by = $1")) return importStub.row && importStub.row.started_by === params[0] ? [importStub.row] : [];
  if (text.includes("FROM sales_reports WHERE report_id = $1::uuid")) {
    const r = reportStub.row;
    return r && r.report_id === params[0] && (r.requested_by === params[1] || params[2] === true) ? [r] : [];
  }
  if (text.includes("INSERT INTO sales_reports")) {
    // Like Postgres: after the insert the run exists, owned by the person who started it.
    const now = "2026-12-05 09:00:00+00";
    reportStub.row = { report_id: params[0], status: "running", stage: "queued", pages_read: 0, order_count: null, year: params[2], note: null, requested_by: params[1], created_at: now, updated_at: now, published_at: null, summary: null };
    return [];
  }
  if (text.includes("UPDATE sales_reports") && text.includes("RETURNING")) return [{ ok: 1 }];
  if (text.includes("FROM tenants")) {
    const row = session.org ? tiers.get(session.org) : undefined;
    return row ? [row] : [];
  }
  if (text.includes("INSERT INTO company_playbook")) {
    const org = session.org ?? "";
    const old = savedPlaybooks.get(org);
    const next: StubPlaybook = {
      monthly_revenue_target: params[3] ? (params[0] as number | null) : (old?.monthly_revenue_target ?? null),
      product_terms: (params[1] as string[] | null) ?? old?.product_terms ?? [],
      sign_off_steps: (params[2] as string[] | null) ?? old?.sign_off_steps ?? [],
      version: (old?.version ?? 0) + 1,
    };
    savedPlaybooks.set(org, next);
    return [next];
  }
  if (text.includes("FROM company_playbook")) {
    const row = session.org ? savedPlaybooks.get(session.org) : undefined;
    return row ? [row] : [];
  }
  if (text.includes("INSERT INTO company_settings")) {
    const org = session.org ?? "";
    const old = savedSettings.get(org) ?? { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 0 };
    const next = {
      currency: (params[0] as string | null) ?? old.currency,
      fiscal_year_start_month: (params[1] as number | null) ?? old.fiscal_year_start_month,
      sales_threshold: (params[2] as number | null) ?? old.sales_threshold,
    };
    savedSettings.set(org, next);
    return [next];
  }
  if (text.includes("FROM company_settings")) {
    const row = session.org ? savedSettings.get(session.org) : undefined;
    return row ? [row] : [];
  }
  if (text.includes("FROM orders o") && text.includes("LIMIT $7")) return ORDERS.slice(0, Number(params[6]));
  if (text.includes("FROM customers WHERE customer_id")) return [{ customer_id: 1 }];
  if (text.includes("FROM products WHERE product_id")) return [{ product_id: 1 }, { product_id: 2 }];
  if (text.includes("INSERT INTO orders")) return [{ order_id: 7 }];
  if (text.includes("FROM orders o JOIN customers c")) return [{ order_id: 7, ordered_at: "2026-12-01", customer_id: 1, customer: "Ada", city: "Karachi" }];
  if (text.includes("FROM order_items i JOIN products p")) {
    return [{ line_no: 1, product_id: 1, product: "Rice", quantity: 2, unit_price: 10, line_total: 20 }];
  }
  if (text.includes("AS revenue") && text.includes("LIMIT $3")) return [{ id: 1, label: "Rice", orders: 2, units: 4, revenue: 40 }];
  if (text.includes("information_schema.columns")) {
    return [{ table_name: "customers", column_name: "customer_id", data_type: "integer", is_nullable: "NO" }];
  }
  if (text.includes("pg_constraint")) {
    return [{ table_name: "customers", kind: "p", definition: "PRIMARY KEY (org_id, customer_id)" }];
  }
  if (text.includes("staging.sales_1nf") && text.includes("to_char")) {
    return [{ month: "2026-01", revenue: 100, orders: 2 }];
  }
  if (text.includes("to_char")) return [{ month: "2026-01", revenue: 90, orders: 2 }];
  if (text.includes("count(*)::int AS n")) return [{ n: 3 }];
  return [];
}

const CONTROL = /^(BEGIN|COMMIT|ROLLBACK)|set_config/;

export const stubSql = async (text: string, params: readonly unknown[] = [], session: Session = { database: "shared", org: null }): Promise<Row[]> => {
  if (text.includes("set_config('app.tenant_id'")) session.org = String(params[0]);
  const record = { text, params, database: session.database, org: session.org };
  wire.push(record);
  if (CONTROL.test(text)) {
    if (/^(COMMIT|ROLLBACK)/.test(text)) session.org = null; // transaction-local, like the real thing
    return [];
  }
  if (text.includes("FROM tenants")) {
    registry.push(record);
    return answer(text, params, session);
  }
  calls.push(record);
  if (failNext) {
    failNext = false;
    throw Object.assign(new Error("connection to ep-secret-host.neon.tech refused (password=hunter2)"), { code: "08006" });
  }
  return answer(text, params, session);
};

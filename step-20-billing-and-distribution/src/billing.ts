// Plans, usage limits and Stripe billing (step 20).
//
// The rules this file keeps:
//  - Stripe is used in TEST MODE only. A key that is not a test key is refused before any call is made.
//  - A Checkout session is created on the server, for the signed-in company, and its id is recorded against that company
//    (billing_refs). The webhook finds the company from that record, NEVER from anything Stripe's metadata or the event
//    body says about a company.
//  - The plan changes only when a Stripe webhook says so. Coming back from the Checkout page changes nothing.
//  - Each Stripe event is applied once (stripe_events), and an event older than the newest one applied is ignored.
import { forTenant, type Connect, type Sql } from "./db";
import type { ToolName } from "./permissions";

export const PLAN_NAMES = ["free", "pro", "team"] as const;
export type PlanName = (typeof PLAN_NAMES)[number];
export const PAID_PLANS = ["pro", "team"] as const satisfies readonly PlanName[];
export type PaidPlan = (typeof PAID_PLANS)[number];

export interface PlanInfo {
  plan: PlanName;
  monthly_calls: number;
  /** Bulk imports and sales reports run in the background; only paid plans may start them. */
  background: boolean;
  /** Stripe's word for the subscription, or "none" when the company never subscribed. */
  status: string;
}

/** What each tool call counts against the monthly limit. Anything not listed costs 1; the tools in FREE_TOOLS cost nothing. */
export const TOOL_COST: Partial<Record<ToolName, number>> = {
  search_sales_policy: 2,
  find_products: 2,
  add_policy_document: 5,
  bulk_import_orders: 25,
  start_sales_report: 50,
  generate_sales_report: 50,
};
/** Always allowed and never counted, so a company at its limit can still see its plan and upgrade. */
export const FREE_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan", "list_my_companies"]);
/** Tools that start background work. */
export const BACKGROUND_TOOLS: ReadonlySet<string> = new Set(["bulk_import_orders", "start_sales_report", "generate_sales_report"]);

export const costOf = (tool: string): number => (FREE_TOOLS.has(tool) ? 0 : (TOOL_COST as Record<string, number | undefined>)[tool] ?? 1);
/** The month a count belongs to: YYYY-MM in UTC. */
export const monthOf = (now: Date = new Date()): string => now.toISOString().slice(0, 7);
/** The first day of the next month (UTC), when the count starts again. */
export function nextMonthStart(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

export const PLAN_LABEL: Record<PlanName, string> = { free: "Free", pro: "Pro", team: "Team" };
const isPlan = (v: unknown): v is PlanName => typeof v === "string" && (PLAN_NAMES as readonly string[]).includes(v);

// ---- reading the plan ------------------------------------------------------------------------

/** This company's plan with its limits. No billing row means the company never subscribed: the free plan. */
export async function readPlan(sql: Sql): Promise<PlanInfo> {
  const rows = await sql(
    `SELECT p.plan, p.monthly_calls, p.background, coalesce(b.status, 'none') AS status
       FROM plans p LEFT JOIN company_billing b ON true
      WHERE p.plan = coalesce(b.plan, 'free')`,
  );
  const row = rows[0];
  if (!row || !isPlan(row.plan)) throw new Error("The plans table has no row for this plan.");
  return { plan: row.plan, monthly_calls: Number(row.monthly_calls), background: Boolean(row.background), status: String(row.status) };
}

export const planFor = (connect: Connect, orgId: string): Promise<PlanInfo> => forTenant(connect, orgId, readPlan, { readOnly: true });

export const NOTE_PLAN_ENDED = "Your company's plan no longer includes background work (it was cancelled or changed), so this was stopped. Nothing further was changed.";

/** The run-time check for queued and long-running work: may this company still run background jobs, right now? */
export async function backgroundAllowed(connect: Connect, orgId: string): Promise<boolean> {
  return (await planFor(connect, orgId)).background;
}

// ---- messages ----------------------------------------------------------------------------------

export const upgradeUrl = (origin: string) => `${origin}/billing/upgrade`;

export function limitMessage(plan: PlanInfo, used: number, origin: string, admin: boolean, cost: number): string {
  const who = admin ? "Run the upgrade_plan tool to get a secure Stripe Checkout link." : "Ask a company admin to upgrade the plan (they can run upgrade_plan).";
  return `Monthly limit reached: your company has used ${used} of ${plan.monthly_calls} calls on the ${PLAN_LABEL[plan.plan]} plan, and this call needs ${cost} more. Nothing was done. The count starts again on ${nextMonthStart()}. ${who} Upgrade details open outside the chat: ${upgradeUrl(origin)}`;
}

export function backgroundMessage(plan: PlanInfo, origin: string, admin: boolean): string {
  const who = admin ? "Run upgrade_plan to move to Pro or Team." : "Ask a company admin to upgrade (they can run upgrade_plan).";
  return `Background work (bulk imports and sales reports) is not part of the ${PLAN_LABEL[plan.plan]} plan. Nothing was started. ${who} Details: ${upgradeUrl(origin)}`;
}

// ---- Stripe: calls ---------------------------------------------------------------------------

/** Test keys only: sk_test_ or a restricted rk_test_ key. A live key is refused before anything is sent. */
export function isTestKey(key: string | undefined): key is string {
  return typeof key === "string" && /^(sk|rk)_test_[A-Za-z0-9]{8,}$/.test(key);
}

export interface StripeApi {
  createCheckoutSession(input: { priceId: string; successUrl: string; cancelUrl: string }): Promise<{ id: string; url: string }>;
}

export class StripeError extends Error {}

export function stripeApi(secretKey: string, call: (input: string, init: RequestInit) => Promise<Response> = (i, init) => fetch(i, init)): StripeApi {
  if (!isTestKey(secretKey)) throw new StripeError("STRIPE_SECRET_KEY must be a Stripe TEST key (sk_test_… or rk_test_…). This bootcamp never uses live mode.");
  return {
    async createCheckoutSession({ priceId, successUrl, cancelUrl }) {
      const body = new URLSearchParams({ mode: "subscription", "line_items[0][price]": priceId, "line_items[0][quantity]": "1", success_url: successUrl, cancel_url: cancelUrl });
      const response = await call("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      // The error text from Stripe is never passed on: it can echo request details.
      if (!response.ok) throw new StripeError(`Stripe refused to create the Checkout session (HTTP ${response.status}).`);
      const json = (await response.json()) as { id?: unknown; url?: unknown; livemode?: unknown };
      if (typeof json.id !== "string" || typeof json.url !== "string" || json.livemode === true) throw new StripeError("Stripe returned an unexpected Checkout session.");
      return { id: json.id, url: json.url };
    },
  };
}

/** Records the session against the company that asked for it. The webhook finds the company from this row. */
export async function recordCheckout(sql: Sql, input: { sessionId: string; plan: PaidPlan; userId: string }): Promise<void> {
  await sql("INSERT INTO billing_refs (ref, org_id, kind, plan, created_by) VALUES ($1, current_setting('app.tenant_id', true), 'checkout_session', $2, $3)", [input.sessionId, input.plan, input.userId]);
}

// ---- Stripe: the webhook --------------------------------------------------------------------

const enc = new TextEncoder();
const hexBytes = (hex: string): Uint8Array | null => (/^(?:[0-9a-f]{2})+$/i.test(hex) ? Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)) : null);

/**
 * Checks the `Stripe-Signature` header: `t=<seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. The body must be the exact
 * bytes Stripe sent (read as text before any parsing). A timestamp more than 5 minutes off is refused, so a captured
 * request cannot be replayed later. The comparison is constant-time (crypto.subtle.verify).
 */
export async function verifyStripeSignature(rawBody: string, header: string | null, secret: string, nowSeconds: number, toleranceSeconds = 300): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("=") as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const timestamp = Number(t);
  if (!t || !Number.isInteger(timestamp) || Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const [k, v] of parts) {
    const sig = k === "v1" ? hexBytes(v ?? "") : null;
    if (sig && (await crypto.subtle.verify("HMAC", key, sig, enc.encode(`${t}.${rawBody}`)))) return true;
  }
  return false;
}

/** Signs a body the way Stripe does. Used by the tests, and by `stripe trigger` stand-ins. */
export async function signStripeBody(rawBody: string, secret: string, timestamp: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`)));
  return `t=${timestamp},v1=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export interface StripeEvent {
  id: string;
  type: string;
  /** Seconds since the epoch. Used to ignore an event older than one already applied. */
  created: number;
  data: { object: Record<string, unknown> };
}

export function parseStripeEvent(rawBody: string): StripeEvent | null {
  let v: unknown;
  try {
    v = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const e = v as { id?: unknown; type?: unknown; created?: unknown; livemode?: unknown; data?: { object?: unknown } };
  if (typeof e.id !== "string" || typeof e.type !== "string" || !Number.isInteger(e.created) || !e.data || typeof e.data.object !== "object" || e.data.object === null) return null;
  if (e.livemode === true) return null; // test mode only
  return { id: e.id, type: e.type, created: e.created as number, data: { object: e.data.object as Record<string, unknown> } };
}

export type WebhookOutcome = "applied" | "duplicate" | "stale" | "ignored" | "unknown_company";
export interface WebhookResult {
  outcome: WebhookOutcome;
  orgId?: string;
  /** The company's plan after this event (for the usage object to copy). */
  plan?: PlanInfo;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length <= 255 ? v : null);
const ACTIVE = new Set(["active", "trialing", "past_due"]);
const ENDED = new Set(["canceled", "unpaid", "incomplete_expired"]);

/** Which company a Stripe id belongs to, from our own record. Sees exactly this one row (app.billing_lookup), nothing else. */
export async function lookupCompany(connect: Connect, ref: string): Promise<string | null> {
  const conn = await connect();
  try {
    await conn.query("BEGIN READ ONLY");
    try {
      await conn.query("SELECT set_config('app.billing_lookup', $1, true)", [ref]);
      const rows = (await conn.query("SELECT org_id FROM billing_refs WHERE ref = $1", [ref])).rows;
      await conn.query("COMMIT");
      return rows[0] ? String(rows[0].org_id) : null;
    } catch (error) {
      await conn.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    await conn.end().catch(() => undefined);
  }
}

export interface WebhookDeps {
  connect: Connect;
  /** Stripe price id -> plan, from the Worker's vars. */
  priceToPlan: Record<string, PaidPlan>;
}

/** Applies one verified Stripe event. Returns what happened; the caller answers 200 for every outcome except a thrown error. */
export async function handleStripeEvent(deps: WebhookDeps, event: StripeEvent): Promise<WebhookResult> {
  const object = event.data.object;
  let refs: string[];
  if (event.type === "checkout.session.completed") {
    refs = [str(object.id)].filter((r): r is string => r !== null);
    // Only a finished subscription checkout changes a plan.
    if (object.mode !== "subscription" || (object.payment_status !== "paid" && object.payment_status !== "no_payment_required")) return { outcome: "ignored" };
  } else if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    refs = [str(object.id), str(object.customer)].filter((r): r is string => r !== null);
  } else {
    return { outcome: "ignored" };
  }

  // The company comes from OUR record of the id, never from metadata or any other field in the event.
  let orgId: string | null = null;
  for (const ref of refs) {
    orgId = await lookupCompany(deps.connect, ref);
    if (orgId) break;
  }
  if (!orgId) return { outcome: "unknown_company" };
  const company = orgId;

  return forTenant(deps.connect, company, async (sql) => {
    // Lock this company's billing row so two events for it are applied one after the other.
    const current = (await sql("SELECT plan, status, last_event_created FROM company_billing FOR UPDATE"))[0];
    const stale = current !== undefined && event.created < Number(current.last_event_created);
    const recorded = await sql("INSERT INTO stripe_events (org_id, event_id, type, applied, created) VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING event_id", [event.id, event.type, !stale, event.created]);
    if (recorded.length === 0) return { outcome: "duplicate" as const, orgId: company, plan: await readPlan(sql) };
    if (stale) return { outcome: "stale" as const, orgId: company, plan: await readPlan(sql) };

    let plan: PlanName | null = null;
    let status: string;
    if (event.type === "checkout.session.completed") {
      const session = str(object.id) as string;
      const asked = (await sql("SELECT plan FROM billing_refs WHERE ref = $1 AND kind = 'checkout_session'", [session]))[0]?.plan;
      plan = isPlan(asked) && asked !== "free" ? asked : null;
      status = "active";
      for (const [kind, ref] of [["customer", str(object.customer)], ["subscription", str(object.subscription)]] as const) {
        // A Stripe id that already belongs to another company stays with it (DO NOTHING): ids cannot be taken over.
        if (ref) await sql("INSERT INTO billing_refs (ref, org_id, kind) VALUES ($1, current_setting('app.tenant_id', true), $2) ON CONFLICT DO NOTHING", [ref, kind]);
      }
    } else if (event.type === "customer.subscription.deleted") {
      plan = "free";
      status = "canceled";
    } else {
      status = str(object.status) ?? "unknown";
      if (ENDED.has(status)) plan = "free";
      else if (ACTIVE.has(status)) {
        const items = (object.items as { data?: { price?: { id?: unknown } }[] } | undefined)?.data ?? [];
        const price = str(items[0]?.price?.id);
        plan = price ? deps.priceToPlan[price] ?? null : null; // an unknown price keeps the current plan
      }
    }
    await sql(
      `INSERT INTO company_billing (org_id, plan, status, last_event_created) VALUES (current_setting('app.tenant_id', true), coalesce($1::text, 'free'), $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET plan = coalesce($1::text, company_billing.plan), status = EXCLUDED.status, last_event_created = EXCLUDED.last_event_created, updated_at = now()`,
      [plan, status, event.created],
    );
    return { outcome: "applied" as const, orgId: company, plan: await readPlan(sql) };
  });
}

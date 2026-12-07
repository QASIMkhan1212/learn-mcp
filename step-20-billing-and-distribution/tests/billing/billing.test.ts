// Billing on a real Postgres (PGlite) and in pure code (step 20): the plans table, how a Checkout session is tied to a company,
// the Stripe webhook's rules (the company comes from OUR record, an event applies once, an older event is ignored), the run-time
// plan check, the test-key guard and the signature check. The Worker-level tests (limits, upgrade, the webhook route) are in worker.test.ts.
import { beforeAll, describe, expect, it } from "vitest";
import { backgroundAllowed, handleStripeEvent, isTestKey, lookupCompany, parseStripeEvent, planFor, readPlan, recordCheckout, signStripeBody, stripeApi, verifyStripeSignature, type StripeEvent } from "../../src/billing";
import { forTenant } from "../../src/db";
import { buildDatabase, ORG_A, ORG_B, type TestDatabase } from "../../test/sql/harness";

let db: TestDatabase;
beforeAll(async () => {
  db = await buildDatabase([ORG_A, ORG_B]);
});
const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2], readOnly = false) => forTenant(db.connect, org, fn, { readOnly });
const deps = () => ({ connect: db.connect, priceToPlan: { price_pro: "pro", price_team: "team" } as const });
const count = async (table: string, org: string) => Number(((await db.pg.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [org])).rows[0] as { n: number }).n);

let seq = 0;
const event = (type: string, object: Record<string, unknown>, created: number, id = `evt_${++seq}`): StripeEvent => ({ id, type, created, data: { object } });
const completed = (session: string, extra: Record<string, unknown> = {}) => ({ id: session, mode: "subscription", payment_status: "paid", customer: `cus_${session}`, subscription: `sub_${session}`, ...extra });
const updated = (sub: string, status: string, price = "price_pro") => ({ id: sub, customer: `cus_${sub}`, status, items: { data: [{ price: { id: price } }] } });

describe("the plans", () => {
  it("are three rows in Neon, and a company with no billing row is on the free plan", async () => {
    const plans = (await db.pg.query("SELECT plan, monthly_calls, background FROM plans ORDER BY sort_order")).rows;
    expect(plans).toEqual([{ plan: "free", monthly_calls: 200, background: false }, { plan: "pro", monthly_calls: 5000, background: true }, { plan: "team", monthly_calls: 50000, background: true }]);
    expect(await planFor(db.connect, ORG_A)).toEqual({ plan: "free", monthly_calls: 200, background: false, status: "none" });
  });
});

describe("a Checkout session", () => {
  it("is recorded against the company that asked for it, and the webhook finds the company from that record alone", async () => {
    await as(ORG_A, (sql) => recordCheckout(sql, { sessionId: "cs_a1", plan: "pro", userId: "ada" }));
    expect(await lookupCompany(db.connect, "cs_a1")).toBe(ORG_A);
    expect(await lookupCompany(db.connect, "cs_nobody")).toBeNull();
  });

  it("cannot be listed or read by another company, and a lookup reveals only the one row asked for", async () => {
    expect(await as(ORG_B, (sql) => sql("SELECT ref FROM billing_refs"), true)).toEqual([]);
    const conn = await db.connect();
    try {
      await conn.query("BEGIN READ ONLY");
      await conn.query("SELECT set_config('app.billing_lookup', 'cs_a1', true)");
      const rows = (await conn.query("SELECT ref FROM billing_refs")).rows;
      await conn.query("COMMIT");
      expect(rows).toEqual([{ ref: "cs_a1" }]); // exactly that id: no listing of the others
    } finally {
      await conn.end();
    }
  });

  it("cannot be recorded for another company", async () => {
    await expect(as(ORG_A, (sql) => sql("INSERT INTO billing_refs (ref, org_id, kind, plan) VALUES ('cs_forged', $1, 'checkout_session', 'team')", [ORG_B]))).rejects.toThrow();
  });
});

describe("the webhook", () => {
  it("moves the company to the plan it asked for, once the checkout completes", async () => {
    const result = await handleStripeEvent(deps(), event("checkout.session.completed", completed("cs_a1"), 100));
    expect(result.outcome).toBe("applied");
    expect(result.orgId).toBe(ORG_A);
    expect(await planFor(db.connect, ORG_A)).toMatchObject({ plan: "pro", status: "active", background: true });
    // The customer and subscription ids are now ours too, so later events find the company.
    expect(await lookupCompany(db.connect, "sub_cs_a1")).toBe(ORG_A);
  });

  it("changes nothing for an unfinished or unpaid checkout", async () => {
    await as(ORG_B, (sql) => recordCheckout(sql, { sessionId: "cs_b_unpaid", plan: "team", userId: "bea" }));
    const result = await handleStripeEvent(deps(), event("checkout.session.completed", completed("cs_b_unpaid", { payment_status: "unpaid" }), 110));
    expect(result.outcome).toBe("ignored");
    expect((await planFor(db.connect, ORG_B)).plan).toBe("free");
  });

  it("takes the company from our record, never from metadata: A's session cannot change B even if its metadata names B", async () => {
    await as(ORG_A, (sql) => recordCheckout(sql, { sessionId: "cs_a_meta", plan: "team", userId: "ada" }));
    const sneaky = completed("cs_a_meta", { metadata: { org_id: ORG_B, orgId: ORG_B, client_reference_id: ORG_B }, client_reference_id: ORG_B });
    const result = await handleStripeEvent(deps(), event("checkout.session.completed", sneaky, 120));
    expect(result.orgId).toBe(ORG_A);
    expect(await count("company_billing", ORG_B)).toBe(0);
    expect((await planFor(db.connect, ORG_B)).plan).toBe("free");
    expect((await planFor(db.connect, ORG_A)).plan).toBe("team");
  });

  it("does nothing for a session or subscription we never recorded", async () => {
    const result = await handleStripeEvent(deps(), event("checkout.session.completed", completed("cs_unknown", { metadata: { org_id: ORG_B } }), 130));
    expect(result.outcome).toBe("unknown_company");
    expect(await count("company_billing", ORG_B)).toBe(0);
    expect((await handleStripeEvent(deps(), event("customer.subscription.updated", updated("sub_unknown", "active"), 131))).outcome).toBe("unknown_company");
  });

  it("applies a duplicate event once", async () => {
    await as(ORG_B, (sql) => recordCheckout(sql, { sessionId: "cs_b_dup", plan: "pro", userId: "bea" }));
    const e = event("checkout.session.completed", completed("cs_b_dup"), 200, "evt_dup");
    expect((await handleStripeEvent(deps(), e)).outcome).toBe("applied");
    // Someone downgrades B by hand; replaying the old event must not undo it.
    await as(ORG_B, (sql) => sql("UPDATE company_billing SET plan = 'free'"));
    const again = await handleStripeEvent(deps(), e);
    expect(again.outcome).toBe("duplicate");
    expect(again.plan?.plan).toBe("free"); // the current truth is reported, nothing was re-applied
    expect(await count("stripe_events", ORG_B)).toBe(1);
  });

  it("ignores an older event that arrives after a newer one", async () => {
    // B's subscription is cancelled at t=300 ...
    expect((await handleStripeEvent(deps(), event("customer.subscription.deleted", { id: "sub_cs_b_dup", customer: "cus_cs_b_dup" }, 300))).outcome).toBe("applied");
    expect(await planFor(db.connect, ORG_B)).toMatchObject({ plan: "free", status: "canceled" });
    // ... and a delayed "active" event from t=250 arrives afterwards.
    const late = await handleStripeEvent(deps(), event("customer.subscription.updated", updated("sub_cs_b_dup", "active"), 250));
    expect(late.outcome).toBe("stale");
    expect(await planFor(db.connect, ORG_B)).toMatchObject({ plan: "free", status: "canceled" });
    const row = (await db.pg.query("SELECT applied FROM stripe_events WHERE org_id = $1 AND created = 250", [ORG_B])).rows[0];
    expect(row).toEqual({ applied: false });
  });

  it("follows subscription updates: a price maps to a plan, an unknown price keeps the plan, an ended status returns to free", async () => {
    expect((await handleStripeEvent(deps(), event("customer.subscription.updated", updated("sub_cs_a1", "active", "price_team"), 400))).plan?.plan).toBe("team");
    expect((await handleStripeEvent(deps(), event("customer.subscription.updated", updated("sub_cs_a1", "past_due", "price_unknown"), 410))).plan).toMatchObject({ plan: "team", status: "past_due" });
    expect((await handleStripeEvent(deps(), event("customer.subscription.updated", updated("sub_cs_a1", "unpaid"), 420))).plan).toMatchObject({ plan: "free", status: "unpaid" });
  });

  it("ignores event types it does not handle", async () => {
    expect((await handleStripeEvent(deps(), event("invoice.paid", { id: "in_1" }, 500))).outcome).toBe("ignored");
  });

  it("a Stripe id that belongs to one company cannot be claimed by another", async () => {
    await as(ORG_B, (sql) => recordCheckout(sql, { sessionId: "cs_b_steal", plan: "pro", userId: "bea" }));
    await handleStripeEvent(deps(), event("checkout.session.completed", completed("cs_b_steal", { customer: "cus_cs_a1", subscription: "sub_cs_a1" }), 600));
    expect(await lookupCompany(db.connect, "cus_cs_a1")).toBe(ORG_A);
    expect(await lookupCompany(db.connect, "sub_cs_a1")).toBe(ORG_A);
  });
});

describe("background work after a cancellation", () => {
  it("is allowed on a paid plan and refused at the next check once the subscription is cancelled", async () => {
    await as(ORG_A, (sql) => recordCheckout(sql, { sessionId: "cs_a_bg", plan: "pro", userId: "ada" }));
    await handleStripeEvent(deps(), event("checkout.session.completed", completed("cs_a_bg"), 700));
    expect(await backgroundAllowed(db.connect, ORG_A)).toBe(true);
    await handleStripeEvent(deps(), event("customer.subscription.deleted", { id: "sub_cs_a_bg", customer: "cus_cs_a_bg" }, 710));
    expect(await backgroundAllowed(db.connect, ORG_A)).toBe(false);
  });
});

describe("what each company sees", () => {
  it("is its own plan row only", async () => {
    expect((await as(ORG_A, (sql) => sql("SELECT DISTINCT org_id FROM company_billing"), true)).every((r) => r.org_id === ORG_A)).toBe(true);
    expect((await as(ORG_A, (sql) => sql("SELECT DISTINCT org_id FROM stripe_events"), true)).every((r) => r.org_id === ORG_A)).toBe(true);
    expect((await as(ORG_A, readPlan, true)).plan).toBeDefined();
  });
});

describe("Stripe keys", () => {
  it("accepts only test keys, and refuses a live key before any call is made", () => {
    expect(isTestKey("sk_test_0123456789abcdef")).toBe(true);
    expect(isTestKey("rk_test_0123456789abcdef")).toBe(true);
    expect(isTestKey("sk_live_0123456789abcdef")).toBe(false);
    expect(isTestKey(undefined)).toBe(false);
    expect(() => stripeApi("sk_live_0123456789abcdef", async () => { throw new Error("must not be called"); })).toThrow(/TEST key/);
  });

  it("creates a subscription Checkout session with a test key, and refuses a response that is live mode", async () => {
    const seen: { url: string; body: string; auth: string }[] = [];
    const reply = (json: unknown) => async (url: string, init: RequestInit) => {
      seen.push({ url, body: String(init.body), auth: String((init.headers as Record<string, string>).authorization) });
      return Response.json(json);
    };
    const ok = await stripeApi("sk_test_0123456789abcdef", reply({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" })).createCheckoutSession({ priceId: "price_pro", successUrl: "https://x.example/ok", cancelUrl: "https://x.example/no" });
    expect(ok).toEqual({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    expect(seen[0]?.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(seen[0]?.body).toContain("mode=subscription");
    expect(seen[0]?.body).not.toContain("metadata"); // the company is never put in Stripe's hands
    await expect(stripeApi("sk_test_0123456789abcdef", reply({ id: "cs_1", url: "https://x", livemode: true })).createCheckoutSession({ priceId: "p", successUrl: "https://x", cancelUrl: "https://x" })).rejects.toThrow(/unexpected/);
  });
});

describe("the signature", () => {
  const SECRET = "whsec_test_0123456789abcdef";
  const body = JSON.stringify({ id: "evt_1", type: "invoice.paid", created: 1, livemode: false, data: { object: {} } });
  const now = 1_800_000_000;

  it("accepts the body Stripe signed and nothing else", async () => {
    const header = await signStripeBody(body, SECRET, now);
    expect(await verifyStripeSignature(body, header, SECRET, now)).toBe(true);
    expect(await verifyStripeSignature(body + " ", header, SECRET, now)).toBe(false); // one byte changed
    expect(await verifyStripeSignature(body, header, "whsec_other_secret_value", now)).toBe(false);
    expect(await verifyStripeSignature(body, null, SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(body, "t=abc,v1=zz", SECRET, now)).toBe(false);
  });

  it("refuses an old signature, so a captured request cannot be replayed later", async () => {
    const header = await signStripeBody(body, SECRET, now - 301);
    expect(await verifyStripeSignature(body, header, SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(body, await signStripeBody(body, SECRET, now - 299), SECRET, now)).toBe(true);
  });

  it("parses only well-formed, test-mode events", () => {
    expect(parseStripeEvent(body)?.id).toBe("evt_1");
    expect(parseStripeEvent("not json")).toBeNull();
    expect(parseStripeEvent(JSON.stringify({ id: "e", type: "t", created: 1, livemode: true, data: { object: {} } }))).toBeNull();
    expect(parseStripeEvent(JSON.stringify({ id: "e", type: "t", data: {} }))).toBeNull();
  });
});

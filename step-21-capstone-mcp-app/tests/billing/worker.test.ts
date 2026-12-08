// Plans, limits and upgrades through the whole Worker (step 20): the monthly limit is exact under parallel calls, a company at
// its limit gets a clear message with a link, upgrade_plan is for admins only and never takes a card in the chat, the plan changes
// only when Stripe's signed webhook says so, and The SQL of the billing
// tables is tested on Postgres in billing.test.ts.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signStripeBody } from "../../src/billing";
import { usageFor } from "../../src/company-usage";
import type { Conn } from "../../src/db";
import { handleWebhookRequest } from "../../src/stripe-webhook";
import screenSource from "../../widgets/src/plan-usage.tsx?raw";
import { call, callConfirmed, connectAs, ORIGIN, signUpAndConnect, type Person } from "../../test/workers/helpers";
import { billingStub, calls, wire } from "../../test/workers/stub-sql";

void exports;
const text = (r: { content?: unknown }) => JSON.stringify(r.content);
const orgOf = async (p: Person) => String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(p.userId).first<{ id: string }>())?.id);
const setRole = (p: Person, role: string) => env.DB.prepare('UPDATE member SET role = ?2 WHERE "userId" = ?1').bind(p.userId, role).run();
const usageOf = (org: string) => usageFor(env.COMPANY_USAGE, `org:${org}`);
const setPlan = (org: string, plan: "free" | "pro" | "team", monthlyCalls: number, background = plan !== "free") =>
  runInDurableObject(usageOf(org), async (instance) => void instance.setPlan({ plan, monthlyCalls, background, status: plan === "free" ? "none" : "active" }));
const resetUsage = (org: string) => runInDurableObject(usageOf(org), async (_i, state) => void (await state.storage.deleteAll()));

let ada: Person;
let bea: Person;
let adaOrg: string;
let beaOrg: string;
beforeAll(async () => {
  ada = await signUpAndConnect("ada-billing@example.com", "Ada Billing");
  bea = await signUpAndConnect("bea-billing@example.com", "Bea Billing");
  adaOrg = await orgOf(ada);
  beaOrg = await orgOf(bea);
}, 60_000);
beforeEach(async () => {
  calls.length = 0;
  wire.length = 0;
  billingStub.plans.clear();
  billingStub.failPlan = false;
  await resetUsage(adaOrg);
  await resetUsage(beaOrg);
});
afterEach(() => vi.restoreAllMocks());

describe("get_my_plan", () => {
  it("shows the plan and this month's usage, and never counts against the limit", async () => {
    await setPlan(adaOrg, "free", 200);
    const client = await connectAs(ada);
    await client.callTool({ name: "list_products", arguments: {} });
    for (let i = 0; i < 3; i++) await client.callTool({ name: "get_my_plan", arguments: {} });
    const result = await client.callTool({ name: "get_my_plan", arguments: {} });
    expect(result.structuredContent).toMatchObject({ plan: "free", plan_label: "Free", used: 1, limit: 200, remaining: 199, background_work: false, can_upgrade: true });
    expect(text(result)).toContain("1 of 200");
  });

  it("tells a plain member that only an admin can upgrade", async () => {
    await setRole(ada, "member");
    try {
      const result = await (await connectAs(ada)).callTool({ name: "get_my_plan", arguments: {} });
      expect(result.structuredContent).toMatchObject({ can_upgrade: false });
    } finally {
      await setRole(ada, "admin");
    }
  });

  it("reads the plan from Neon the first time (the company's own row), then from the company's usage object", async () => {
    billingStub.plans.set(beaOrg, "pro");
    const client = await connectAs(bea);
    await client.callTool({ name: "get_my_plan", arguments: {} });
    await client.callTool({ name: "get_my_plan", arguments: {} });
    const reads = calls.filter((c) => c.text.includes("FROM plans p"));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ org: beaOrg, database: "shared" });
    expect((await client.callTool({ name: "get_my_plan", arguments: {} })).structuredContent).toMatchObject({ plan: "pro", limit: 5000 });
  });

  it("opens the plan screen and has no payment field in it", async () => {
    const tool = (await (await connectAs(ada)).listTools()).tools.find((t) => t.name === "get_my_plan");
    expect((tool?._meta as { ui?: { resourceUri?: string } }).ui?.resourceUri).toBe("ui://stockroom/plan-usage.html");
    // The screens share one bundle, so check the plan screen's own source: it only shows things.
    expect(screenSource.replace(/^\s*\/\/.*$/gm, "")).not.toMatch(/<input|<form|<button|<select|textarea|stripe\.com|card/i);
  });
});

describe("the monthly limit", () => {
  it("is exact: 20 parallel calls cannot pass a limit of 10", async () => {
    await setPlan(adaOrg, "free", 10);
    const client = await connectAs(ada);
    const results = await Promise.all(Array.from({ length: 20 }, () => client.callTool({ name: "list_products", arguments: {} })));
    expect(results.filter((r) => !r.isError)).toHaveLength(10);
    expect(results.filter((r) => r.isError)).toHaveLength(10);
    expect(await runInDurableObject(usageOf(adaOrg), async (i) => i.usage(new Date().toISOString().slice(0, 7)))).toEqual({ used: 10, limit: 10 });
  });

  it("answers with a clear, recoverable message and a link that opens outside the chat, and does no work", async () => {
    await setPlan(adaOrg, "free", 2);
    const client = await connectAs(ada);
    await client.callTool({ name: "list_products", arguments: {} });
    await client.callTool({ name: "list_products", arguments: {} });
    calls.length = 0;
    const result = await client.callTool({ name: "list_products", arguments: {} });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Monthly limit reached");
    expect(text(result)).toContain("2 of 2");
    expect(text(result)).toContain("upgrade_plan");
    expect(text(result)).toContain(`${ORIGIN}/billing/upgrade`);
    expect(calls.filter((c) => c.text.includes("FROM products"))).toHaveLength(0); // the tool did not run
  });

  it("tells a plain member to ask an admin, and still lets anyone see the plan", async () => {
    await setRole(ada, "member");
    try {
      await setPlan(adaOrg, "free", 1);
      const client = await connectAs(ada);
      await client.callTool({ name: "list_products", arguments: {} });
      const blocked = await client.callTool({ name: "list_products", arguments: {} });
      expect(text(blocked)).toContain("Ask a company admin");
      expect((await client.callTool({ name: "get_my_plan", arguments: {} })).isError).toBeFalsy();
    } finally {
      await setRole(ada, "admin");
    }
  });

  it("counts each company on its own", async () => {
    await setPlan(adaOrg, "free", 1);
    await setPlan(beaOrg, "free", 1);
    await (await connectAs(ada)).callTool({ name: "list_products", arguments: {} });
    expect((await (await connectAs(ada)).callTool({ name: "list_products", arguments: {} })).isError).toBe(true);
    expect((await (await connectAs(bea)).callTool({ name: "list_products", arguments: {} })).isError).toBeFalsy(); // Ada's count is not Bea's
  });

  it("weighs costly tools more: the dashboard costs 3", async () => {
    await setPlan(adaOrg, "free", 3);
    const client = await connectAs(ada);
    await client.callTool({ name: "show_inventory_dashboard", arguments: {} });
    expect(await runInDurableObject(usageOf(adaOrg), async (i) => i.usage(new Date().toISOString().slice(0, 7)))).toMatchObject({ used: 3 });
    expect((await client.callTool({ name: "show_inventory_dashboard", arguments: {} })).isError).toBe(true); // 3 + 3 > 3
  });

  it("fails closed: if the plan cannot be read, nothing runs", async () => {
    billingStub.failPlan = true;
    const result = await (await connectAs(bea)).callTool({ name: "list_products", arguments: {} });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("could not be checked");
    expect(text(result)).not.toContain("plans unavailable");
  });
});

describe("upgrade_plan", () => {
  const stripeReply = () =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://api.stripe.com/")) return Response.json({ id: "cs_test_up1", url: "https://checkout.stripe.com/c/pay/cs_test_up1" });
      throw new Error(`unexpected fetch ${url}`);
    });

  it("refuses a plain member before Stripe is touched", async () => {
    await setRole(ada, "member");
    const spy = stripeReply();
    try {
      const result = await (await connectAs(ada)).callTool({ name: "upgrade_plan", arguments: { plan: "pro" } });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("403");
      expect(spy).not.toHaveBeenCalled();
      expect(wire.filter((w) => w.text.includes("billing_refs"))).toHaveLength(0);
    } finally {
      await setRole(ada, "admin");
    }
  });

  it("creates the Checkout session on the server, records it against the caller's company, and hands back the link as text", async () => {
    await setPlan(adaOrg, "free", 200);
    const spy = stripeReply();
    const result = await (await connectAs(ada)).callTool({ name: "upgrade_plan", arguments: { plan: "pro" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ checkout_url: "https://checkout.stripe.com/c/pay/cs_test_up1", plan: "pro" });
    expect(text(result)).toContain("checkout.stripe.com");
    const sent = spy.mock.calls.find((c) => String(c[0]).includes("api.stripe.com"));
    const init = sent?.[1] as RequestInit;
    expect(String(init.body)).toContain("price_test_pro");
    expect(String(init.body)).not.toContain(adaOrg); // the company is not sent to Stripe at all
    expect(String((init.headers as Record<string, string>).authorization)).toMatch(/^Bearer sk_test_/);
    const recorded = calls.find((c) => c.text.includes("INSERT INTO billing_refs"));
    expect(recorded).toMatchObject({ org: adaOrg, params: ["cs_test_up1", "pro", ada.userId] });
    // Nothing changed the plan: only the webhook does that.
    expect(wire.filter((w) => /company_billing/.test(w.text) && /INSERT|UPDATE/.test(w.text))).toHaveLength(0);
    expect((await (await connectAs(ada)).callTool({ name: "get_my_plan", arguments: {} })).structuredContent).toMatchObject({ plan: "free" });
  });

  it("uses a URL-mode elicitation when the client can open links, with no card form, and creates no second session on the retry", async () => {
    await setPlan(adaOrg, "free", 200);
    const spy = stripeReply();
    const asked: { mode?: string; url?: string; message: string; requestedSchema?: unknown }[] = [];
    const client = new Client({ name: "url-client", version: "1.0.0" }, { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: { form: {}, url: {} } } });
    client.setRequestHandler("elicitation/create", async (request) => {
      asked.push(request.params as never);
      return { action: "accept" } as never;
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { requestInit: { headers: { authorization: `Bearer ${ada.token}` } }, fetch: (url, init) => exports.default.fetch(new Request(url, init)) }));
    const result = await client.callTool({ name: "upgrade_plan", arguments: { plan: "team" } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ mode: "url", url: "https://checkout.stripe.com/c/pay/cs_test_up1" });
    expect(asked[0]?.requestedSchema).toBeUndefined(); // a link, never a form asking for card details
    expect(text(result)).toContain("plan changes as soon as Stripe confirms");
    expect(spy.mock.calls.filter((c) => String(c[0]).includes("api.stripe.com"))).toHaveLength(1);
  });

  it("says so when billing is not set up or Stripe fails, without passing on Stripe's text", async () => {
    await setPlan(adaOrg, "free", 200);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("secret internal detail sk_test_leak", { status: 500 }));
    const result = await (await connectAs(ada)).callTool({ name: "upgrade_plan", arguments: { plan: "pro" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Nothing was changed");
    expect(text(result)).not.toContain("secret internal detail");
  });

  it("does not offer the plan the company already has", async () => {
    await setPlan(adaOrg, "pro", 5000);
    const spy = stripeReply();
    const result = await (await connectAs(ada)).callTool({ name: "upgrade_plan", arguments: { plan: "pro" } });
    expect(result.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it("works even when the company is at its limit (it never counts)", async () => {
    await setPlan(adaOrg, "free", 1);
    stripeReply();
    const client = await connectAs(ada);
    await client.callTool({ name: "list_products", arguments: {} });
    expect((await client.callTool({ name: "list_products", arguments: {} })).isError).toBe(true);
    expect((await client.callTool({ name: "upgrade_plan", arguments: { plan: "pro" } })).isError).toBeFalsy();
  });
});

describe("the webhook route", () => {
  const body = (event: Record<string, unknown>) => JSON.stringify({ livemode: false, created: Math.floor(Date.now() / 1000), ...event });
  const post = async (raw: string, signature: string | null) => call("/stripe/webhook", { method: "POST", headers: signature ? { "stripe-signature": signature } : {}, body: raw });
  const sign = (raw: string, at = Math.floor(Date.now() / 1000)) => signStripeBody(raw, env.STRIPE_WEBHOOK_SECRET as string, at);

  it("refuses a request with no signature, a wrong one, or an old one, and changes nothing", async () => {
    const raw = body({ id: "evt_x", type: "customer.subscription.deleted", data: { object: { id: "sub_1", customer: "cus_1" } } });
    expect((await post(raw, null)).status).toBe(400);
    expect((await post(raw, await signStripeBody(raw, "whsec_wrong_secret_value", Math.floor(Date.now() / 1000)))).status).toBe(400);
    expect((await post(raw, await sign(raw, 1_000_000))).status).toBe(400);
    expect((await post(raw + " ", await sign(raw))).status).toBe(400); // body changed after signing
    expect(calls.filter((c) => c.text.includes("company_billing"))).toHaveLength(0);
  });

  it("answers 405 to anything but POST, and 400 to a live-mode event", async () => {
    expect((await call("/stripe/webhook")).status).toBe(405);
    const live = JSON.stringify({ id: "evt_l", type: "x", created: 1, livemode: true, data: { object: {} } });
    expect((await post(live, await sign(live))).status).toBe(400);
  });

  it("answers 200 and does nothing for an event about a company we never recorded", async () => {
    const raw = body({ id: "evt_u", type: "customer.subscription.updated", data: { object: { id: "sub_unknown", customer: "cus_unknown", status: "active", metadata: { org_id: adaOrg } } } });
    const response = await post(raw, await sign(raw));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "unknown_company" });
    expect(wire.filter((w) => /INSERT INTO (company_billing|stripe_events)/.test(w.text))).toHaveLength(0);
  });

  /** A tiny pretend database: just enough for one checkout.session.completed for `org`, recording what was written. */
  const fakeDatabase = (org: string, plan: string) => {
    const written: string[] = [];
    const connect = async (): Promise<Conn> => ({
      async end() {},
      async query(sql: string) {
        if (/INSERT/.test(sql)) written.push(sql);
        if (sql.includes("SELECT org_id FROM billing_refs")) return { rows: [{ org_id: org }] };
        if (sql.includes("INSERT INTO stripe_events")) return { rows: [{ event_id: "x" }] };
        if (sql.includes("SELECT plan FROM billing_refs")) return { rows: [{ plan }] };
        if (sql.includes("FROM plans p LEFT JOIN company_billing")) return { rows: [{ plan, monthly_calls: plan === "team" ? 50000 : 5000, background: true, status: "active" }] };
        return { rows: [] };
      },
    });
    return { connect, written };
  };
  const completedBody = (id: string) => body({ id: `evt_${id}`, type: "checkout.session.completed", data: { object: { id, mode: "subscription", payment_status: "paid", customer: `cus_${id}`, subscription: `sub_${id}` } } });
  const request = async (raw: string) => new Request(`${ORIGIN}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": await sign(raw) }, body: raw });

  it("applies a signed checkout event, and copies the new plan to the company's usage object so the next call uses it", async () => {
    await setPlan(adaOrg, "free", 200);
    const raw = completedBody("cs_w1");
    const db = fakeDatabase(adaOrg, "team");
    const response = await handleWebhookRequest(await request(raw), env, { connect: db.connect });
    expect(await response.json()).toMatchObject({ received: true, outcome: "applied" });
    expect(db.written.some((s) => s.includes("INSERT INTO company_billing"))).toBe(true);
    expect((await (await connectAs(ada)).callTool({ name: "get_my_plan", arguments: {} })).structuredContent).toMatchObject({ plan: "team", limit: 50000 });
  });

  it("answers 500 when the plan could not be saved, so Stripe sends the event again", async () => {
    const raw = completedBody("cs_w2");
    const broken = async (): Promise<Conn> => ({ async end() {}, async query() { throw new Error("neon down"); } });
    expect((await handleWebhookRequest(await request(raw), env, { connect: broken })).status).toBe(500);
  });
});

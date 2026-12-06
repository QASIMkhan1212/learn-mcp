// Business events through the whole Worker (step 15): the order.created and sales.threshold_reached events that
// create_order records, the Events methods over real JSON-RPC (list, poll, subscribe, unsubscribe), the
// list_recent_events fallback tool, and the queue consumer that posts signed webhooks. The SQL of the events
// table is tested on Postgres in tests/events/events.sql.test.ts.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeEvents } from "../../src/event-consumer";
import { decodeCursor, encodeCursor, EVENTS_QUEUE_NAME } from "../../src/events";
import { createRouter } from "../../src/router";
import { tenantObjectName } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import { sign, SECRET_RE } from "../../src/webhook";
import { connectAs, signUpAndConnect, type Person } from "../../test/workers/helpers";
import { calls, eventStub, savedSettings, setFailNext, wire } from "../../test/workers/stub-sql";
import { rpc } from "./rpc";

void exports;
let ada: Person;
let bob: Person;
let adaOrg: string;
let bobOrg: string;
const orgOf = async (p: Person) => String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(p.userId).first<{ id: string }>())?.id);
const stateOf = (orgId: string, userId: string) => userStateFor(env.USER_STATE, tenantObjectName({ orgId, userId }));
const SECRET = "whsec_" + btoa("0123456789abcdef0123456789abcdef");
const HOOK = "https://hooks.example.com/stockroom";
const order = { customer_id: 1, items: [{ product_id: 1, quantity: 2 }] };

beforeAll(async () => {
  ada = await signUpAndConnect("ada-events@example.com", "Ada Events");
  bob = await signUpAndConnect("bob-events@example.com", "Bob Events");
  adaOrg = await orgOf(ada);
  bobOrg = await orgOf(bob);
}, 60_000);

beforeEach(async () => {
  calls.length = 0;
  wire.length = 0;
  setFailNext(false);
  eventStub.rows = [];
  eventStub.monthTotal = 0;
  savedSettings.clear();
  for (const [org, p] of [[adaOrg, ada], [bobOrg, bob]] as const) await runInDurableObject(stateOf(org, p.userId), async (_i, state) => void (await state.storage.deleteAll()));
});
afterEach(() => vi.restoreAllMocks());

/** Pretends to be the subscriber's server: echoes a verification challenge, records every other post. */
function fakeReceiver(handler: (url: string, body: string, headers: Headers) => Response | undefined = () => undefined) {
  const posts: { url: string; body: string; headers: Headers }[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith("https://hooks.example.com") && !url.startsWith("https://down.example.com")) return real(input, init);
    const body = String(init?.body ?? "");
    const headers = new Headers(init?.headers);
    posts.push({ url, body, headers });
    const custom = handler(url, body, headers);
    if (custom) return custom;
    const parsed = JSON.parse(body) as { type?: string; challenge?: string };
    return parsed.type === "verification" ? Response.json({ challenge: parsed.challenge }) : new Response("ok");
  });
  return posts;
}

const subscribe = (p: Person, params: Record<string, unknown> = {}) => rpc(p, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: HOOK, secret: SECRET }, ...params });

describe("recording", () => {
  it("create_order saves order.created in the same transaction, with ids and numbers only", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "create_order", arguments: order });
    expect(result.isError).toBeFalsy();
    const row = eventStub.rows.find((r) => r.name === "order.created");
    expect(row).toMatchObject({ org: adaOrg, event_id: "evt_order_created_7", data: { orderId: 7, customerId: 1, customer: "Ada", lines: 1, total: 20 } });
    // The event INSERT sits between BEGIN and COMMIT, with the order's own INSERTs.
    const texts = wire.map((w) => w.text);
    const insertAt = texts.findIndex((t) => t.includes("INSERT INTO events"));
    expect(texts.indexOf("BEGIN")).toBeLessThan(insertAt);
    expect(insertAt).toBeLessThan(texts.lastIndexOf("COMMIT"));
    expect(calls.find((c) => c.text.includes("INSERT INTO events"))?.params).not.toContain(adaOrg); // the company is set in the database
  });

  it("records no event when the order is refused", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "create_order", arguments: { customer_id: 1, items: [{ product_id: 1, quantity: 1 }], order_date: "2999-01-01" } });
    expect(result.isError).toBe(true);
    expect(eventStub.rows).toHaveLength(0);
  });

  it("records sales.threshold_reached once when the month reaches the company's threshold, and not when the threshold is off", async () => {
    const client = await connectAs(ada);
    eventStub.monthTotal = 500;
    await client.callTool({ name: "create_order", arguments: order });
    expect(eventStub.rows.map((r) => r.name)).toEqual(["order.created"]); // threshold 0 means off

    savedSettings.set(adaOrg, { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 400 });
    await client.callTool({ name: "create_order", arguments: order });
    await client.callTool({ name: "create_order", arguments: order });
    const thresholds = eventStub.rows.filter((r) => r.name === "sales.threshold_reached");
    expect(thresholds).toHaveLength(1); // the id is built from month and threshold, so a second order adds nothing
    expect(thresholds[0]?.data).toMatchObject({ total: 500, threshold: 400 });
  });

  it("does not reach the threshold below it", async () => {
    savedSettings.set(adaOrg, { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 400 });
    eventStub.monthTotal = 399.99;
    await (await connectAs(ada)).callTool({ name: "create_order", arguments: order });
    expect(eventStub.rows.map((r) => r.name)).toEqual(["order.created"]);
  });
});

describe("discovery and events/list", () => {
  it("declares the Events extension next to Tasks, and lists two events with poll and webhook, never push", async () => {
    const discover = await rpc(ada, "server/discover", {});
    const extensions = (discover.json.result as { capabilities: { extensions: Record<string, unknown> } }).capabilities.extensions;
    expect(Object.keys(extensions)).toEqual(expect.arrayContaining(["io.modelcontextprotocol/events", "io.modelcontextprotocol/tasks"]));
    const list = await rpc(ada, "events/list", {});
    const events = (list.json.result as { events: { name: string; delivery: string[]; inputSchema: unknown }[] }).events;
    expect(events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of events) expect(e.delivery).toEqual(["poll", "webhook"]);
  });
});

describe("events/poll", () => {
  it("starts from now with a null cursor, then returns only what came after, and keeps the cursor when nothing is new", async () => {
    const client = await connectAs(ada);
    await client.callTool({ name: "create_order", arguments: order }); // before the first poll: not returned
    const first = (await rpc(ada, "events/poll", { name: "order.created", cursor: null })).json.result as { events: unknown[]; cursor: string };
    expect(first.events).toEqual([]);
    expect(decodeCursor(first.cursor)).toBe("1");

    await client.callTool({ name: "create_order", arguments: order }); // same stub order id 7: a repeat of the same event id
    const same = (await rpc(ada, "events/poll", { name: "order.created", cursor: first.cursor })).json.result as { events: unknown[]; cursor: string };
    expect(same.events).toEqual([]);
    expect(same.cursor).toBe(first.cursor);

    eventStub.rows.push({ org: adaOrg, seq: 2, event_id: "evt_order_created_8", name: "order.created", occurred_at: new Date().toISOString(), data: { orderId: 8 } });
    const next = (await rpc(ada, "events/poll", { name: "order.created", cursor: first.cursor })).json.result as { events: { eventId: string; cursor: string }[]; cursor: string; hasMore: boolean; truncated: boolean };
    expect(next.events.map((e) => e.eventId)).toEqual(["evt_order_created_8"]);
    expect(next.cursor).toBe(next.events[0]?.cursor);
    expect(next).toMatchObject({ hasMore: false, truncated: false });
  });

  it("pages with maxEvents and says hasMore", async () => {
    const now = new Date().toISOString();
    for (let n = 1; n <= 3; n++) eventStub.rows.push({ org: adaOrg, seq: n, event_id: `e${n}`, name: "order.created", occurred_at: now, data: {} });
    const page = (await rpc(ada, "events/poll", { name: "order.created", cursor: encodeCursor(0), maxEvents: 2 })).json.result as { events: unknown[]; hasMore: boolean };
    expect(page.events).toHaveLength(2);
    expect(page.hasMore).toBe(true);
  });

  it("does not replay events older than maxAgeMs and says it truncated", async () => {
    eventStub.rows.push({ org: adaOrg, seq: 1, event_id: "old", name: "order.created", occurred_at: new Date(Date.now() - 3600_000).toISOString(), data: {} });
    const result = (await rpc(ada, "events/poll", { name: "order.created", cursor: encodeCursor(0), maxAgeMs: 60_000 })).json.result as { events: unknown[]; truncated: boolean; cursor: string };
    expect(result).toMatchObject({ events: [], truncated: true });
    expect(decodeCursor(result.cursor)).toBe("1"); // moved on to now, so the same gap is not reported again
  });

  it("shows a company only its own events", async () => {
    const now = new Date().toISOString();
    eventStub.rows.push({ org: bobOrg, seq: 1, event_id: "bobs", name: "order.created", occurred_at: now, data: { secret: "bob" } });
    const mine = (await rpc(ada, "events/poll", { name: "order.created", cursor: encodeCursor(0) })).json.result as { events: unknown[] };
    expect(mine.events).toEqual([]);
    const his = (await rpc(bob, "events/poll", { name: "order.created", cursor: encodeCursor(0) })).json.result as { events: { eventId: string }[] };
    expect(his.events.map((e) => e.eventId)).toEqual(["bobs"]);
  });

  it("refuses a cursor it did not issue, an unknown event and arguments", async () => {
    expect((await rpc(ada, "events/poll", { name: "order.created", cursor: "not-a-cursor" })).json.error?.code).toBe(-32602);
    expect((await rpc(ada, "events/poll", { name: "invoice.paid", cursor: null })).json.error).toMatchObject({ code: -32023 });
    expect((await rpc(ada, "events/poll", { name: "order.created", cursor: null, arguments: { min_total: 5 } })).json.error?.code).toBe(-32602);
  });
});

describe("list_recent_events", () => {
  it("returns the latest events oldest first with a cursor, then only newer ones after it, for this company only", async () => {
    const now = new Date().toISOString();
    for (let n = 1; n <= 3; n++) eventStub.rows.push({ org: adaOrg, seq: n, event_id: `e${n}`, name: "order.created", occurred_at: now, data: { orderId: n } });
    eventStub.rows.push({ org: bobOrg, seq: 4, event_id: "bobs", name: "order.created", occurred_at: now, data: {} });
    const client = await connectAs(ada);
    const latest = (await client.callTool({ name: "list_recent_events", arguments: { limit: 2 } })).structuredContent as { events: { eventId: string }[]; cursor: string };
    expect(latest.events.map((e) => e.eventId)).toEqual(["e2", "e3"]);
    const after = (await client.callTool({ name: "list_recent_events", arguments: { after_cursor: encodeCursor(1) } })).structuredContent as { events: { eventId: string }[] };
    expect(after.events.map((e) => e.eventId)).toEqual(["e2", "e3"]);
    const none = (await client.callTool({ name: "list_recent_events", arguments: { after_cursor: latest.cursor } })).structuredContent as { events: unknown[]; cursor: string };
    expect(none.events).toEqual([]);
    expect(none.cursor).toBe(latest.cursor);
  });

  it("answers a bad cursor with a recoverable error", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "list_recent_events", arguments: { after_cursor: "xyz" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("not issued by this server");
  });
});

describe("events/subscribe and events/unsubscribe", () => {
  it("verifies the endpoint with a signed challenge, then stores the subscription in the caller's own object", async () => {
    const posts = fakeReceiver();
    const response = await subscribe(ada);
    const result = response.json.result as { id: string; refreshBefore: string; cursor: string; truncated: boolean; deliveryStatus: { active: boolean } };
    expect(result.id).toMatch(/^sub_[0-9a-f]{16}$/);
    expect(result.deliveryStatus.active).toBe(true);
    expect(new Date(result.refreshBefore).getTime()).toBeGreaterThan(Date.now());

    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post.headers.get("webhook-signature")).toBe(await sign(SECRET, post.headers.get("webhook-id")!, post.headers.get("webhook-timestamp")!, post.body));
    expect(JSON.parse(post.body)).toMatchObject({ type: "verification" });
    expect(await stateOf(adaOrg, ada.userId).countSubscriptions()).toBe(1);
    expect(await stateOf(bobOrg, bob.userId).countSubscriptions()).toBe(0);
  });

  it("does not verify again to refresh the same subscription, and extends its life", async () => {
    const posts = fakeReceiver();
    const a = (await subscribe(ada, { ttlMs: 120_000 })).json.result as { id: string; refreshBefore: string };
    const b = (await subscribe(ada, { ttlMs: 3_600_000 })).json.result as { id: string; refreshBefore: string };
    expect(b.id).toBe(a.id);
    expect(posts).toHaveLength(1);
    expect(new Date(b.refreshBefore).getTime()).toBeGreaterThan(new Date(a.refreshBefore).getTime());
    expect(await stateOf(adaOrg, ada.userId).countSubscriptions()).toBe(1);
  });

  it("grants at most a day, whatever was asked, and at least a minute", async () => {
    fakeReceiver();
    const long = (await subscribe(ada, { ttlMs: 10 * 24 * 3600_000 })).json.result as { refreshBefore: string };
    expect(new Date(long.refreshBefore).getTime() - Date.now()).toBeLessThanOrEqual(24 * 3600_000 + 1000);
    const forever = (await subscribe(ada, { ttlMs: null })).json.result as { refreshBefore: string };
    expect(new Date(forever.refreshBefore).getTime() - Date.now()).toBeLessThanOrEqual(24 * 3600_000 + 1000);
    const tiny = (await subscribe(ada, { ttlMs: 1 })).json.result as { refreshBefore: string };
    expect(new Date(tiny.refreshBefore).getTime() - Date.now()).toBeGreaterThan(50_000);
  });

  it("subscribes nothing when the endpoint fails verification, and says why without echoing its reply", async () => {
    fakeReceiver(() => new Response("<html>secret internal page</html>", { status: 200 }));
    const response = await subscribe(ada);
    expect(response.json.error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    expect(JSON.stringify(response.json)).not.toContain("secret internal page");
    expect(await stateOf(adaOrg, ada.userId).countSubscriptions()).toBe(0);
    fakeReceiver(() => new Response("no", { status: 500 }));
    expect((await subscribe(ada)).json.error).toMatchObject({ code: -32027, data: { reason: "http_5xx" } });
  });

  it.each([
    ["http://hooks.example.com/x", /https/],
    ["https://127.0.0.1/x", /host name/],
    ["https://[::1]/x", /host name/],
    ["https://localhost/x", /public host/],
    ["https://metadata.internal/x", /public host/],
    ["https://intranet/x", /public host/],
    ["https://user:pw@hooks.example.com/x", /user name/],
    ["https://hooks.example.com:8443/x", /port/],
    ["not a url", /valid URL/],
  ])("refuses the callback %s before sending anything", async (url, message) => {
    const posts = fakeReceiver();
    const response = await subscribe(ada, { delivery: { mode: "webhook", url, secret: SECRET } });
    expect(response.json.error?.code).toBe(-32602);
    expect(response.json.error?.message).toMatch(message);
    expect(posts).toHaveLength(0);
  });

  it("refuses a weak secret, a mode other than webhook, an unknown event and arguments", async () => {
    const posts = fakeReceiver();
    expect((await subscribe(ada, { delivery: { mode: "webhook", url: HOOK, secret: "short" } })).json.error?.code).toBe(-32602);
    expect((await subscribe(ada, { delivery: { mode: "webhook", url: HOOK, secret: "whsec_" + btoa("tiny") } })).json.error?.code).toBe(-32602);
    expect((await subscribe(ada, { delivery: { mode: "push" } })).json.error?.code).toBe(-32026);
    expect((await subscribe(ada, { name: "nope" })).json.error?.code).toBe(-32023);
    expect((await subscribe(ada, { arguments: { a: 1 } })).json.error?.code).toBe(-32602);
    expect(posts).toHaveLength(0);
  });

  it("holds at most ten subscriptions per person", async () => {
    fakeReceiver();
    for (let n = 0; n < 10; n++) expect((await subscribe(ada, { delivery: { mode: "webhook", url: `https://hooks.example.com/${n}`, secret: SECRET } })).json.error).toBeUndefined();
    expect((await subscribe(ada, { delivery: { mode: "webhook", url: "https://hooks.example.com/11", secret: SECRET } })).json.error).toMatchObject({ code: -32025 });
    // Refreshing one that exists is still allowed.
    expect((await subscribe(ada, { delivery: { mode: "webhook", url: "https://hooks.example.com/3", secret: SECRET } })).json.error).toBeUndefined();
  });

  it("gives two people the same url two separate subscriptions, and unsubscribe only removes the caller's own", async () => {
    fakeReceiver();
    const a = (await subscribe(ada)).json.result as { id: string };
    const b = (await subscribe(bob)).json.result as { id: string };
    expect(a.id).not.toBe(b.id);
    const gone = await rpc(bob, "events/unsubscribe", { name: "order.created", delivery: { url: HOOK } });
    expect(gone.json.result).toMatchObject({ resultType: "complete" });
    expect(await stateOf(bobOrg, bob.userId).countSubscriptions()).toBe(0);
    expect(await stateOf(adaOrg, ada.userId).countSubscriptions()).toBe(1);
    // Repeating it is fine.
    expect((await rpc(bob, "events/unsubscribe", { name: "order.created", delivery: { url: HOOK } })).json.error).toBeUndefined();
  });

  it("tells a client that resumes from an older cursor that events were skipped", async () => {
    fakeReceiver();
    eventStub.rows.push({ org: adaOrg, seq: 5, event_id: "e5", name: "order.created", occurred_at: new Date().toISOString(), data: {} });
    const result = (await subscribe(ada, { cursor: encodeCursor(1) })).json.result as { truncated: boolean; cursor: string };
    expect(result.truncated).toBe(true);
    expect(decodeCursor(result.cursor)).toBe("5");
  });
});

describe("delivery (the queue consumer)", () => {
  const deps = (fetchFn: typeof fetch) => ({ db: env.DB, router: createRouter(env), userState: env.USER_STATE, sender: { fetch: fetchFn, now: () => 1_800_000_000_000 } });
  const addEvent = (org: string, n: number) => eventStub.rows.push({ org, seq: n, event_id: `evt_${n}`, name: "order.created", occurred_at: "2026-12-05T09:00:00.000Z", data: { orderId: n } });
  const batch = (...bodies: unknown[]) => {
    const messages = bodies.map((body) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() }));
    return { batch: { queue: EVENTS_QUEUE_NAME, messages } as unknown as MessageBatch<unknown>, messages };
  };
  const msg = (org: string, userId: string, eventId: string) => ({ envelope: { orgId: org, userId, requestId: "r1" }, eventId });
  const subscribeDirect = (org: string, userId: string, url = HOOK) => stateOf(org, userId).putSubscription({ id: `sub_${userId.slice(0, 8)}`, name: "order.created", url, secret: SECRET, refreshBefore: Date.now() + 3_600_000 });

  it("posts the event signed, with the event id as the message id, and acknowledges", async () => {
    addEvent(adaOrg, 1);
    await subscribeDirect(adaOrg, ada.userId);
    const posted: { url: string; init: RequestInit }[] = [];
    const { batch: b, messages } = batch(msg(adaOrg, ada.userId, "evt_1"));
    await consumeEvents(b, deps((async (url, init) => (posted.push({ url: String(url), init: init! }), new Response("ok"))) as typeof fetch));
    expect(messages[0]?.ack).toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    const headers = new Headers(posted[0]!.init.headers);
    expect(posted[0]!.init.redirect).toBe("manual");
    expect(headers.get("webhook-id")).toBe("evt_1");
    const body = String(posted[0]!.init.body);
    expect(JSON.parse(body)).toMatchObject({ eventId: "evt_1", name: "order.created", data: { orderId: 1 } });
    expect(headers.get("webhook-signature")).toBe(await sign(SECRET, "evt_1", headers.get("webhook-timestamp")!, body));
    expect(SECRET_RE.test(SECRET)).toBe(true);
    expect((await stateOf(adaOrg, ada.userId).getSubscription(`sub_${ada.userId.slice(0, 8)}`))?.lastDeliveryAt).not.toBeNull();
  });

  it("does not post the same event twice when the queue hands it over again", async () => {
    addEvent(adaOrg, 1);
    await subscribeDirect(adaOrg, ada.userId);
    const fetchFn = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;
    await consumeEvents(batch(msg(adaOrg, ada.userId, "evt_1")).batch, deps(fetchFn));
    await consumeEvents(batch(msg(adaOrg, ada.userId, "evt_1")).batch, deps(fetchFn));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("retries a failing receiver with a delay, records only the category of the failure, and delivers once it recovers", async () => {
    addEvent(adaOrg, 1);
    await subscribeDirect(adaOrg, ada.userId);
    const down = batch(msg(adaOrg, ada.userId, "evt_1"));
    await consumeEvents(down.batch, deps((async () => new Response("<h1>stack trace</h1>", { status: 503 })) as typeof fetch));
    expect(down.messages[0]?.ack).not.toHaveBeenCalled();
    expect(down.messages[0]?.retry).toHaveBeenCalledWith({ delaySeconds: 10 });
    const sub = await stateOf(adaOrg, ada.userId).getSubscription(`sub_${ada.userId.slice(0, 8)}`);
    expect(sub?.lastError).toBe("http_5xx");
    expect(JSON.stringify(sub)).not.toContain("stack trace");
    const up = batch(msg(adaOrg, ada.userId, "evt_1"));
    await consumeEvents(up.batch, deps((async () => new Response("ok")) as typeof fetch));
    expect(up.messages[0]?.ack).toHaveBeenCalled();
  });

  it("removes a subscription the receiver says is gone (410), and gives up on a too-large event (413) without retrying", async () => {
    addEvent(adaOrg, 1);
    await subscribeDirect(adaOrg, ada.userId);
    const gone = batch(msg(adaOrg, ada.userId, "evt_1"));
    await consumeEvents(gone.batch, deps((async () => new Response("", { status: 410 })) as typeof fetch));
    expect(gone.messages[0]?.ack).toHaveBeenCalled();
    expect(await stateOf(adaOrg, ada.userId).countSubscriptions()).toBe(0);

    await subscribeDirect(adaOrg, ada.userId);
    const big = batch(msg(adaOrg, ada.userId, "evt_1"));
    await consumeEvents(big.batch, deps((async () => new Response("", { status: 413 })) as typeof fetch));
    expect(big.messages[0]?.ack).toHaveBeenCalled();
  });

  it("delivers a company's event only to that company's current members, never to another company's people or to someone who left", async () => {
    addEvent(adaOrg, 1);
    await subscribeDirect(adaOrg, ada.userId, "https://hooks.example.com/ada");
    await subscribeDirect(bobOrg, bob.userId, "https://hooks.example.com/bob"); // a member of a different company
    await subscribeDirect(adaOrg, bob.userId, "https://hooks.example.com/left"); // bob is NOT a member of ada's company
    const urls: string[] = [];
    await consumeEvents(batch(msg(adaOrg, ada.userId, "evt_1")).batch, deps((async (url) => (urls.push(String(url)), new Response("ok"))) as typeof fetch));
    expect(urls).toEqual(["https://hooks.example.com/ada"]);
  });

  it("never delivers an event that does not belong to the message's company", async () => {
    addEvent(bobOrg, 1); // exists, but only in bob's company
    await subscribeDirect(adaOrg, ada.userId);
    const fetchFn = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;
    const { batch: b, messages } = batch(msg(adaOrg, ada.userId, "evt_1"));
    await consumeEvents(b, deps(fetchFn));
    expect(fetchFn).not.toHaveBeenCalled();
    expect(messages[0]?.ack).toHaveBeenCalled();
  });

  it("drops an expired subscription and a message without a tenant envelope", async () => {
    addEvent(adaOrg, 1);
    await stateOf(adaOrg, ada.userId).putSubscription({ id: "sub_old", name: "order.created", url: HOOK, secret: SECRET, refreshBefore: Date.now() - 1 });
    const fetchFn = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;
    const { batch: b, messages } = batch(msg(adaOrg, ada.userId, "evt_1"), { eventId: "evt_1" }, "garbage");
    await consumeEvents(b, deps(fetchFn));
    expect(fetchFn).not.toHaveBeenCalled();
    for (const m of messages) expect(m.ack).toHaveBeenCalled();
  });

  it("retries a message when the database is unavailable", async () => {
    addEvent(adaOrg, 1);
    setFailNext(true);
    const { batch: b, messages } = batch(msg(adaOrg, ada.userId, "evt_1"));
    await consumeEvents(b, deps(vi.fn() as unknown as typeof fetch));
    expect(messages[0]?.retry).toHaveBeenCalled();
    expect(messages[0]?.ack).not.toHaveBeenCalled();
  });
});

describe("subscriptions in the Durable Object", () => {
  it("expire by themselves and are not counted or delivered afterwards", async () => {
    const state = stateOf(adaOrg, ada.userId);
    await state.putSubscription({ id: "sub_a", name: "order.created", url: HOOK, secret: SECRET, refreshBefore: Date.now() + 50 });
    expect(await state.countSubscriptions()).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    expect(await state.countSubscriptions()).toBe(0);
    expect(await state.dueSubscriptions("order.created")).toEqual([]);
  });

  it("keep the delivery history when refreshed", async () => {
    const state = stateOf(adaOrg, ada.userId);
    const base = { id: "sub_a", name: "order.created", url: HOOK, secret: SECRET, refreshBefore: Date.now() + 100_000 };
    await state.putSubscription(base);
    await state.recordDelivery("sub_a", "evt_1", null);
    await state.putSubscription({ ...base, refreshBefore: Date.now() + 200_000 });
    expect(await state.alreadyDelivered("sub_a", "evt_1")).toBe(true);
  });
});

// Per-user state through the whole Worker, with REAL Durable Objects (the test runtime runs them):
// the draft order, the write rate limit, the alarm, and which object each user reaches.
import { env, exports } from "cloudflare:workers";
import { evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, SUBMIT_CLAIM_MS, userStateFor, type UserState } from "../../src/user-state";
import { connectAs, signUpAndConnect, type Person, callConfirmed } from "../../test/workers/helpers";
import { calls, setFailNext, wire } from "../../test/workers/stub-sql";

void exports;
const out = <T>(r: { structuredContent?: unknown }) => r.structuredContent as T;
const text = (r: { content?: unknown }) => JSON.stringify(r.content);
const tool = async (p: Person, name: string, args: Record<string, unknown> = {}) => callConfirmed(await connectAs(p), name, args);

interface DraftOut { draft: null | { customer_id: number | null; customer: string | null; lines: { product_id: number; product: string | null; quantity: number; unit_price: number | null; line_total: number | null }[]; total: number; expires_at: string } }

let ada: Person;
let xena: Person;
let adaName: string;
let xenaName: string;
const stubOf = (name: string) => userStateFor(env.USER_STATE, name);

async function orgOf(person: Person): Promise<string> {
  return String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(person.userId).first<{ id: string }>())?.id);
}

beforeAll(async () => {
  ada = await signUpAndConnect("ada-state@example.com", "Ada State");
  xena = await signUpAndConnect("xena-state@example.com", "Xena State");
  adaName = tenantObjectName({ orgId: await orgOf(ada), userId: ada.userId });
  xenaName = tenantObjectName({ orgId: await orgOf(xena), userId: xena.userId });
}, 60_000);

beforeEach(async () => {
  calls.length = 0;
  wire.length = 0;
  setFailNext(false);
  // Start every test with empty objects (storage persists between tests of one file).
  for (const name of [adaName, xenaName]) await runInDurableObject(stubOf(name), async (_i, state) => void (await state.storage.deleteAll()));
});

describe("which object a user reaches", () => {
  it("names it org:<orgId>:user:<userId>, from the verified token, and nothing else", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] });
    const ids = await listDurableObjectIds(env.USER_STATE);
    expect(ids.map(String)).toContain(String(env.USER_STATE.idFromName(adaName)));
    expect(adaName).toMatch(/^org:[^:]+:user:[^:]+$/);
  });

  it("gives two users, and one user in two companies, different objects", () => {
    expect(adaName).not.toBe(xenaName);
    expect(tenantObjectName({ orgId: "org1", userId: "u1" })).not.toBe(tenantObjectName({ orgId: "org2", userId: "u1" }));
    expect(String(env.USER_STATE.idFromName(tenantObjectName({ orgId: "org1", userId: "u1" })))).not.toBe(String(env.USER_STATE.idFromName(tenantObjectName({ orgId: "org2", userId: "u1" }))));
  });

  it("keeps one user's draft out of another's, even if a call names the other user", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 4 }] });
    // Extra fields are not part of any tool's input: they cannot pick an object.
    await tool(xena, "add_to_draft", { customer_id: 2, items: [{ product_id: 2, quantity: 1 }], user_id: ada.userId, object_name: adaName, org_id: "x" }).catch(() => undefined);
    const adas = out<DraftOut>(await tool(ada, "view_draft")).draft;
    const xenas = out<DraftOut>(await tool(xena, "view_draft")).draft;
    expect(adas?.lines).toEqual([expect.objectContaining({ product_id: 1, quantity: 4 })]);
    expect(xenas === null || xenas.lines.every((l) => l.product_id === 2)).toBe(true);
    const direct = await stubOf(adaName).getDraft();
    expect(direct?.lines).toEqual([{ product_id: 1, quantity: 4 }]);
  });
});

describe("the draft order", () => {
  it("is built over several calls: quantities add up, lines can be removed, and view_draft shows names and prices", async () => {
    const first = await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 2 }] });
    expect(first.isError).toBeFalsy();
    await tool(ada, "add_to_draft", { items: [{ product_id: 1, quantity: 3 }, { product_id: 2, quantity: 1 }] });
    const viewed = out<DraftOut>(await tool(ada, "view_draft")).draft!;
    expect(viewed.customer).toBe("Ada Traders");
    expect(viewed.lines).toEqual([
      { product_id: 1, product: "Rice 5kg", quantity: 5, unit_price: 12.5, line_total: 62.5 },
      { product_id: 2, product: "Tea 1kg", quantity: 1, unit_price: 9, line_total: 9 },
    ]);
    expect(viewed.total).toBe(71.5);
    await tool(ada, "add_to_draft", { remove_product_ids: [2] });
    expect(out<DraftOut>(await tool(ada, "view_draft")).draft!.lines.map((l) => l.product_id)).toEqual([1]);
  });

  it("survives the object being evicted from memory, because its storage is durable", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 7 }] });
    await evictDurableObject(stubOf(adaName));
    expect(out<DraftOut>(await tool(ada, "view_draft")).draft!.lines[0]?.quantity).toBe(7);
  });

  it("refuses unknown ids and changes nothing; refuses a future date, an empty call and too many lines", async () => {
    const unknown = await tool(ada, "add_to_draft", { items: [{ product_id: 99, quantity: 1 }] });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toContain("Product 99 was not found");
    expect(await stubOf(adaName).getDraft()).toBeNull();
    expect((await tool(ada, "add_to_draft", { order_date: "2999-01-01" })).isError).toBe(true);
    expect((await tool(ada, "add_to_draft", {})).isError).toBe(true);
    const direct = await stubOf(adaName).addToDraft({ items: Array.from({ length: MAX_DRAFT_LINES + 1 }, (_, i) => ({ product_id: i + 1, quantity: 1 })) });
    expect(direct.ok).toBe(false);
    expect(await stubOf(adaName).getDraft()).toBeNull();
    const big = await stubOf(adaName).addToDraft({ items: [{ product_id: 1, quantity: 10_001 }] });
    expect(big.ok).toBe(false);
  });

  it("clears with clear_draft", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] });
    expect(out<{ cleared: boolean }>(await tool(ada, "clear_draft")).cleared).toBe(true);
    expect(out<DraftOut>(await tool(ada, "view_draft")).draft).toBeNull();
  });
});

describe("submit_draft", () => {
  it("writes the order in one write transaction for the company in the token, and clears the draft only after", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 2 }, { product_id: 2, quantity: 1 }] });
    calls.length = 0;
    wire.length = 0;
    const result = await tool(ada, "submit_draft");
    expect(result.isError).toBeFalsy();
    expect(out<{ order: { order_id: number } }>(result).order.order_id).toBe(7);
    expect(wire[0]?.text).toBe("BEGIN");
    expect(wire.at(-1)?.text).toBe("COMMIT");
    expect(calls.some((c) => c.text.includes("INSERT INTO orders"))).toBe(true);
    const items = calls.find((c) => c.text.includes("INSERT INTO order_items"));
    expect(items?.params[2]).toEqual([2, 1]); // the quantities of the draft's lines
    expect(out<DraftOut>(await tool(ada, "view_draft")).draft).toBeNull();
  });

  it("keeps the draft, and releases the claim, when saving fails", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 2 }] });
    setFailNext(true);
    const failed = await tool(ada, "submit_draft");
    expect(failed.isError).toBe(true);
    setFailNext(false);
    expect(await stubOf(adaName).getDraft()).not.toBeNull();
    const again = await tool(ada, "submit_draft"); // the claim was released, so a retry works
    expect(again.isError).toBeFalsy();
    expect(await stubOf(adaName).getDraft()).toBeNull();
  });

  it("saves exactly one order when two submits arrive together", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 2 }] });
    calls.length = 0;
    const [a, b] = await Promise.all([tool(ada, "submit_draft"), tool(ada, "submit_draft")]);
    expect([a.isError === true, b.isError === true].filter(Boolean)).toHaveLength(1);
    expect(calls.filter((c) => c.text.includes("INSERT INTO orders"))).toHaveLength(1);
  });

  it("refuses an empty draft and a draft without a customer, with a message that says what to do", async () => {
    const empty = await tool(ada, "submit_draft");
    expect(empty.isError).toBe(true);
    expect(text(empty)).toContain("add_to_draft");
    await tool(ada, "add_to_draft", { items: [{ product_id: 1, quantity: 1 }] });
    const noCustomer = await tool(ada, "submit_draft");
    expect(noCustomer.isError).toBe(true);
    expect(text(noCustomer)).toContain("no customer");
    expect(calls.some((c) => c.text.includes("INSERT INTO orders"))).toBe(false);
    expect(await stubOf(adaName).getDraft()).not.toBeNull(); // still there
  });

  it("lets a stuck claim expire, so a crashed submit cannot lock the draft for ever", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] });
    const begin = await stubOf(adaName).beginSubmit();
    expect(begin.ok).toBe(true);
    expect((await stubOf(adaName).beginSubmit()).ok).toBe(false); // claimed
    expect((await stubOf(adaName).addToDraft({ items: [{ product_id: 2, quantity: 1 }] })).ok).toBe(false); // frozen while submitting
    await runInDurableObject(stubOf(adaName), async (_i, state) => {
      const d = state.storage.kv.get<{ submit_started_at: number }>("draft")!;
      state.storage.kv.put("draft", { ...d, submit_started_at: Date.now() - SUBMIT_CLAIM_MS - 1 });
    });
    expect((await stubOf(adaName).beginSubmit()).ok).toBe(true);
  });

  it("will not clear a draft for a submit that no longer holds the claim", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] });
    const begin = await stubOf(adaName).beginSubmit();
    expect(await stubOf(adaName).finishSubmit("not-the-token")).toBe(false);
    expect(await stubOf(adaName).getDraft()).not.toBeNull();
    if (begin.ok) expect(await stubOf(adaName).finishSubmit(begin.token)).toBe(true);
  });
});

describe("the write rate limit", () => {
  it("allows 20 write calls a minute and then says when to try again, without making the change", async () => {
    for (let i = 0; i < 20; i++) expect((await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] })).isError, `call ${i + 1}`).toBeFalsy();
    const refused = await tool(ada, "add_to_draft", { items: [{ product_id: 1, quantity: 1 }] });
    expect(refused.isError).toBe(true);
    const wait = Number(/Wait (\d+) seconds/.exec(text(refused))?.[1]);
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);
    expect(text(refused)).toContain("Nothing was changed");
    expect((await stubOf(adaName).getDraft())?.lines[0]?.quantity).toBe(20); // the refused call added nothing
  });

  it("gates every write tool, and no SQL runs for a refused call", async () => {
    for (let i = 0; i < 20; i++) await stubOf(adaName).checkRate(20, 60_000);
    wire.length = 0;
    const attempts: [string, Record<string, unknown>][] = [
      ["create_order", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] }],
      ["update_company_settings", { currency: "EUR" }],
      ["update_company_playbook", { product_terms: ["x"] }],
      ["add_policy_document", { document_id: "d", title: "t", text: "1. A rule that is long enough." }],
      ["invite_member", { email: "new@example.com" }],
      ["remove_member", { email: "gone@example.com" }],
      ["add_to_draft", { customer_id: 1 }],
      ["clear_draft", {}],
      ["submit_draft", {}],
    ];
    for (const [name, args] of attempts) {
      const result = await tool(ada, name, args);
      expect(result.isError, name).toBe(true);
      expect(text(result), name).toContain("Too many changes");
    }
    // The only SQL a refused call may run is the read that asks whether a policy document would be replaced.
    expect(wire.filter((w) => /INSERT|UPDATE|DELETE/.test(w.text))).toHaveLength(0);
  });

  it("never limits reads", async () => {
    for (let i = 0; i < 20; i++) await stubOf(adaName).checkRate(20, 60_000);
    for (const [name, args] of [["view_draft", {}], ["list_orders", {}], ["get_company_settings", {}], ["get_company_playbook", {}], ["get_sales_summary", { group_by: "month" }]] as const) {
      expect((await tool(ada, name, args)).isError, name).toBeFalsy();
    }
  });

  it("counts per user: one user's limit does not slow another", async () => {
    for (let i = 0; i < 20; i++) await stubOf(adaName).checkRate(20, 60_000);
    expect((await tool(ada, "add_to_draft", { customer_id: 1 })).isError).toBe(true);
    expect((await tool(xena, "add_to_draft", { customer_id: 1 })).isError).toBeFalsy();
  });

  it("is exact when calls arrive together: 30 parallel calls get exactly 20 through", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => stubOf(adaName).checkRate(20, 60_000)));
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
    expect(results.filter((r) => !r.allowed)).toHaveLength(10);
  });

  it("is a sliding window: a refused call is not counted, and waiting lets calls through again", async () => {
    const stub = stubOf(adaName);
    expect((await stub.checkRate(2, 300)).allowed).toBe(true);
    expect((await stub.checkRate(2, 300)).allowed).toBe(true);
    const refused = await stub.checkRate(2, 300);
    expect(refused.allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 350));
    expect((await stub.checkRate(2, 300)).allowed).toBe(true);
  });
});

describe("the alarm", () => {
  it("is set when a draft changes, and a draft that is not a day old survives it", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] });
    expect(await runDurableObjectAlarm(stubOf(adaName))).toBe(true);
    expect(await stubOf(adaName).getDraft()).not.toBeNull();
    // It put the alarm back for the day after the last change.
    const next = await runInDurableObject(stubOf(adaName), async (_i, state) => state.storage.getAlarm());
    expect(next).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 5 * 60_000);
  });

  it("clears a draft untouched for a day", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] });
    await runInDurableObject(stubOf(adaName), async (_i, state) => {
      const d = state.storage.kv.get<{ updated_at: number }>("draft")!;
      state.storage.kv.put("draft", { ...d, updated_at: Date.now() - DRAFT_TTL_MS - 1000 });
    });
    expect(await runDurableObjectAlarm(stubOf(adaName))).toBe(true);
    expect(await stubOf(adaName).getDraft()).toBeNull();
  });

  it("is cancelled when the draft is cleared or submitted, so an empty object has no timer", async () => {
    await tool(ada, "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] });
    await tool(ada, "clear_draft");
    expect(await runInDurableObject(stubOf(adaName), async (_i, state) => state.storage.getAlarm())).toBeNull();
  });

  it("also trims old rate entries, so an idle object keeps no residue", async () => {
    await runInDurableObject(stubOf(adaName), async (instance: UserState, state) => {
      state.storage.kv.put("rate", [Date.now() - 120_000]);
      await instance.alarm();
      expect(state.storage.kv.get("rate")).toBeUndefined();
    });
  });
});

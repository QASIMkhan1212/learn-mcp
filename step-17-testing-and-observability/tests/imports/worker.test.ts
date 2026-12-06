// Bulk import through the whole Worker: the tools (producer side) and the queue consumer, with a
// recording stand-in for Neon and a fake queue. SQL correctness is proven in imports.test.ts.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeImports, NO_LONGER_ADMIN, NO_LONGER_MEMBER, retryDelay, type ConsumerDeps } from "../../src/import-consumer";
import { GAVE_UP, IMPORT_DLQ_NAME, IMPORT_QUEUE_NAME, parseImportCsv, toMessages, type ImportMessage } from "../../src/imports";
import { tenantObjectName } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import { createRouter } from "../../src/router";
import { connectAs, signUpAndConnect, type Person, callConfirmed } from "../../test/workers/helpers";
import { calls, importStub, setFailNext, wire } from "../../test/workers/stub-sql";

void exports;
const text = (r: { content?: unknown }) => JSON.stringify(r.content);
const out = <T>(r: { structuredContent?: unknown }) => r.structuredContent as T;
const tool = async (p: Person, name: string, args: Record<string, unknown> = {}) => callConfirmed(await connectAs(p), name, args);
const HEADER = "customer_id,order_date,product_id,quantity";
const csvOf = (n: number) => `${HEADER}\n${Array.from({ length: n }, () => "1,,1,2").join("\n")}`;

let ada: Person;
let bob: Person;
let xena: Person;
let adaOrg: string;
let xenaOrg: string;
const orgOf = async (p: Person) => String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(p.userId).first<{ id: string }>())?.id);
const setRole = (p: Person, role: string) => env.DB.prepare('UPDATE member SET role = ?2 WHERE "userId" = ?1').bind(p.userId, role).run();

let sent: ImportMessage[][] = [];
const sendSpy = () => vi.spyOn(env.IMPORT_QUEUE, "sendBatch").mockImplementation(async (messages) => {
    sent.push([...messages].map((m) => (m as { body: ImportMessage }).body));
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as unknown as QueueSendBatchResponse;
  });

beforeAll(async () => {
  ada = await signUpAndConnect("ada-import@example.com", "Ada Import");
  bob = await signUpAndConnect("bob-import@example.com", "Bob Import");
  xena = await signUpAndConnect("xena-import@example.com", "Xena Import");
  adaOrg = await orgOf(ada);
  xenaOrg = await orgOf(xena);
}, 60_000);

beforeEach(async () => {
  calls.length = 0;
  wire.length = 0;
  sent = [];
  setFailNext(false);
  importStub.row = null;
  importStub.seen = [];
  importStub.examples = [];
  importStub.summary = [];
  // Fresh rate-limit counters: the objects keep their storage between tests.
  await runInDurableObject(userStateFor(env.USER_STATE, tenantObjectName({ orgId: adaOrg, userId: ada.userId })), async (_i, state) => void (await state.storage.deleteAll()));
  await setRole(ada, "owner");
  await setRole(bob, "member");
});
afterEach(() => vi.restoreAllMocks());

describe("bulk_import_orders", () => {
  it("records the import, then queues batches of 50 that each carry the verified tenant envelope", async () => {
    const spy = sendSpy();
    const result = await tool(ada, "bulk_import_orders", { csv: csvOf(120) });
    expect(result.isError).toBeFalsy();
    const body = out<{ import_id: string; total_rows: number; batches: number; status: string }>(result);
    expect(body).toMatchObject({ total_rows: 120, batches: 3, status: "running" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(sent[0]!.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    for (const m of sent[0]!) {
      expect(m.envelope).toEqual({ orgId: adaOrg, userId: ada.userId, requestId: expect.any(String) });
      expect(m.importId).toBe(body.import_id);
    }
    // The import row was written for Ada's company, in a committed write transaction, BEFORE the send.
    const insert = calls.find((c) => c.text.includes("INSERT INTO imports"));
    expect(insert).toMatchObject({ org: adaOrg });
    expect(insert?.params).toEqual([body.import_id, ada.userId, 120]);
    expect(wire.at(-1)?.text).toBe("COMMIT");
    expect(text(result)).toContain("get_import_status");
  });

  it("takes only the CSV: no company, user or queue in the input", async () => {
    sendSpy();
    await tool(ada, "bulk_import_orders", { csv: csvOf(1), org_id: xenaOrg, user_id: xena.userId, queue: "x" }).catch(() => undefined);
    expect(sent[0]![0]!.envelope.orgId).toBe(adaOrg);
    expect(sent[0]![0]!.envelope.userId).toBe(ada.userId);
  });

  it("is for admins: a member is refused before anything is written or queued", async () => {
    const spy = sendSpy();
    const result = await tool(bob, "bulk_import_orders", { csv: csvOf(2) });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("only company admins");
    expect(spy).not.toHaveBeenCalled();
    expect(calls.some((c) => c.text.includes("INSERT INTO imports"))).toBe(false);
  });

  it("refuses a bad file with a message that says what to fix, and queues nothing", async () => {
    const spy = sendSpy();
    for (const csv of ["a,b,c\n1,2,3", `${HEADER}\n`, "", csvOf(501), `${HEADER}\n${"1".repeat(250)},,1,1`]) {
      const r = await tool(ada, "bulk_import_orders", { csv }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
      expect(r.isError, csv.slice(0, 20)).toBe(true);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(calls.some((c) => c.text.includes("INSERT INTO imports"))).toBe(false);
    expect(text(await tool(ada, "bulk_import_orders", { csv: "a,b,c\n1,2,3" }))).toContain(HEADER);
  });

  it("marks the import failed, and says so, when the queue is down", async () => {
    vi.spyOn(env.IMPORT_QUEUE, "sendBatch").mockRejectedValue(Object.assign(new Error("queue unavailable at q.internal"), { name: "QueueError" }));
    const result = await tool(ada, "bulk_import_orders", { csv: csvOf(3) });
    expect(result.isError).toBe(true);
    expect(text(result)).not.toContain("q.internal");
    const update = calls.find((c) => c.text.includes("UPDATE imports") && c.text.includes("'failed'"));
    expect(update).toBeTruthy();
  });

  it("counts against the write limit", async () => {
    sendSpy();
    for (let i = 0; i < 20; i++) await tool(ada, "bulk_import_orders", { csv: csvOf(1) });
    const refused = await tool(ada, "bulk_import_orders", { csv: csvOf(1) });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Too many changes");
    expect(sent).toHaveLength(20);
  });
});

describe("get_import_status", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  it("shows progress, a few failed rows and the reasons counted, for the caller's own import", async () => {
    importStub.row = { import_id: ID, status: "running", started_by: ada.userId, total_rows: 120, rows_done: 60, rows_failed: 10, note: null, started_at: "2026-12-05" };
    importStub.examples = [{ row_no: 4, reason: "customer_id must be a whole number greater than 0." }];
    importStub.summary = [{ reason: "customer_id must be a whole number greater than 0.", rows: 10 }];
    const r = await tool(ada, "get_import_status", { import_id: ID });
    expect(r.isError, text(r)).toBeFalsy();
    expect(out<{ import: Record<string, unknown> }>(r).import).toMatchObject({ status: "running", finished: false, rows_done: 60, rows_failed: 10, rows_waiting: 50, failed_examples: [{ row: 4 }] });
    expect(text(r)).toContain("still running");
    // It ran as a READ ONLY transaction for the caller's company.
    expect(wire.some((c) => /READ ONLY/.test(c.text))).toBe(true);
    expect(calls.find((c) => c.text.includes("started_by = $2"))?.params).toEqual([ID, ada.userId]);
  });

  it("does not show someone else's import: same answer as a missing one", async () => {
    importStub.row = { import_id: ID, status: "completed", started_by: ada.userId, total_rows: 1, rows_done: 1, rows_failed: 0, note: null, started_at: "2026-12-05" };
    const other = await tool(bob, "get_import_status", { import_id: ID });
    const missing = await tool(bob, "get_import_status", { import_id: "22222222-2222-4222-8222-222222222222" });
    expect(other.isError).toBe(true);
    expect(text(other)).toBe(text(missing));
  });

  it("lists the caller's latest imports when no id is given, and refuses an id that is not a UUID", async () => {
    importStub.row = { import_id: ID, status: "completed", started_by: ada.userId, total_rows: 2, rows_done: 2, rows_failed: 0, note: null, started_at: "2026-12-05" };
    expect(out<{ recent: unknown[] }>(await tool(ada, "get_import_status")).recent).toHaveLength(1);
    expect(out<{ recent: unknown[] }>(await tool(bob, "get_import_status")).recent).toHaveLength(0);
    const bad = await tool(ada, "get_import_status", { import_id: "1 OR 1=1" }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
    expect(bad.isError).toBe(true);
  });
});

// ---- the consumer -----------------------------------------------------------------------

interface FakeMessage { id: string; timestamp: Date; body: unknown; attempts: number; ack: ReturnType<typeof vi.fn>; retry: ReturnType<typeof vi.fn> }
const fakeBatch = (queue: string, bodies: unknown[], attempts = 1) => {
  const messages: FakeMessage[] = bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() }));
  return { batch: { queue, messages, ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<unknown>, messages };
};
const deps = (): ConsumerDeps => ({ db: env.DB, router: createRouter(env), today: () => "2026-12-05" });
const messagesFor = (person: Person, org: string, rows: number, importId = "33333333-3333-4333-8333-333333333333") => {
  const parsed = parseImportCsv(csvOf(rows));
  if (!parsed.ok) throw new Error(parsed.message);
  return toMessages(parsed.rows, { orgId: org, userId: person.userId, requestId: "req-test" }, importId);
};
const runningFor = (person: Person, total: number) => {
  importStub.row = { import_id: "33333333-3333-4333-8333-333333333333", status: "running", started_by: person.userId, total_rows: total, rows_done: 0, rows_failed: 0, note: null, started_at: "2026-12-05" };
};
const orderInserts = () => calls.filter((c) => c.text.includes("INSERT INTO orders"));

describe("the queue consumer", () => {
  it("writes the batch in one transaction for the company in the envelope, then acknowledges", async () => {
    runningFor(ada, 3);
    const { batch, messages } = fakeBatch(IMPORT_QUEUE_NAME, messagesFor(ada, adaOrg, 3));
    await consumeImports(batch, deps());
    expect(orderInserts()).toHaveLength(3);
    expect(wire.map((w) => w.text).filter((t) => /^(BEGIN|COMMIT)/.test(t))).toEqual(["BEGIN", "COMMIT"]);
    expect(orderInserts().every((c) => c.org === adaOrg)).toBe(true);
    expect(messages[0]!.ack).toHaveBeenCalledTimes(1);
    expect(messages[0]!.retry).not.toHaveBeenCalled();
    const recorded = calls.filter((c) => c.text.includes("INSERT INTO import_rows"));
    expect(recorded.map((c) => c.params[1])).toEqual([2, 3, 4]); // one record per CSV line, keyed by row number
  });

  it("skips rows already recorded, so a redelivered message creates no duplicate", async () => {
    runningFor(ada, 3);
    importStub.seen = [2, 3, 4];
    const { batch, messages } = fakeBatch(IMPORT_QUEUE_NAME, messagesFor(ada, adaOrg, 3));
    await consumeImports(batch, deps());
    expect(orderInserts()).toHaveLength(0);
    expect(messages[0]!.ack).toHaveBeenCalled();
  });

  it("re-checks the role each time: demoted mid-import, the next batch is refused and writes nothing", async () => {
    runningFor(ada, 120);
    const [first, second] = messagesFor(ada, adaOrg, 120);
    await consumeImports(fakeBatch(IMPORT_QUEUE_NAME, [first]).batch, deps());
    const written = orderInserts().length;
    expect(written).toBe(50);
    await setRole(ada, "member"); // demoted while the import runs
    const later = fakeBatch(IMPORT_QUEUE_NAME, [second]);
    await consumeImports(later.batch, deps());
    expect(orderInserts()).toHaveLength(written); // nothing more was written
    const refusal = calls.find((c) => c.text.includes("UPDATE imports") && c.text.includes("'refused'"));
    expect(refusal?.params).toEqual(["33333333-3333-4333-8333-333333333333", ada.userId, NO_LONGER_ADMIN]);
    expect(later.messages[0]!.ack).toHaveBeenCalled(); // refused work is not retried
  });

  it("re-checks membership: a person removed mid-import is refused", async () => {
    runningFor(bob, 2);
    await setRole(bob, "admin");
    const bobOrg = await orgOf(bob);
    await env.DB.prepare('DELETE FROM member WHERE "userId" = ?1').bind(bob.userId).run(); // removed from the company
    const { batch, messages } = fakeBatch(IMPORT_QUEUE_NAME, messagesFor(bob, bobOrg, 2));
    await consumeImports(batch, deps());
    expect(orderInserts()).toHaveLength(0);
    expect(calls.find((c) => c.text.includes("'refused'"))?.params[2]).toBe(NO_LONGER_MEMBER);
    expect(messages[0]!.ack).toHaveBeenCalled();
    await env.DB.prepare('INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?1, ?2, ?3, \'member\', ?4)').bind(crypto.randomUUID(), bobOrg, bob.userId, new Date().toISOString()).run();
  });

  it("cannot write into another company: an envelope naming a company the user does not belong to is refused", async () => {
    runningFor(ada, 2);
    const { batch, messages } = fakeBatch(IMPORT_QUEUE_NAME, messagesFor(ada, xenaOrg, 2)); // Ada is not a member of Xena's company
    await consumeImports(batch, deps());
    expect(orderInserts()).toHaveLength(0);
    expect(messages[0]!.ack).toHaveBeenCalled();
  });

  it("drops a message with no valid envelope or body, without touching data and without retrying", async () => {
    const good = messagesFor(ada, adaOrg, 1)[0]!;
    const bad = [{ ...good, envelope: undefined }, { ...good, envelope: { orgId: adaOrg } }, { ...good, v: 2 }, { ...good, rows: [] }, "text", null, { ...good, importId: "not-a-uuid" }];
    const { batch, messages } = fakeBatch(IMPORT_QUEUE_NAME, bad);
    await consumeImports(batch, deps());
    expect(wire).toHaveLength(0);
    for (const m of messages) {
      expect(m.ack).toHaveBeenCalled();
      expect(m.retry).not.toHaveBeenCalled();
    }
  });

  it("acknowledges and writes nothing for an import that does not exist, belongs to another user, or is already finished", async () => {
    const message = messagesFor(ada, adaOrg, 1)[0]!;
    importStub.row = null;
    await consumeImports(fakeBatch(IMPORT_QUEUE_NAME, [message]).batch, deps());
    runningFor(bob, 1); // started by someone else
    await consumeImports(fakeBatch(IMPORT_QUEUE_NAME, [message]).batch, deps());
    runningFor(ada, 1);
    importStub.row!.status = "completed";
    const last = fakeBatch(IMPORT_QUEUE_NAME, [message]);
    await consumeImports(last.batch, deps());
    expect(orderInserts()).toHaveLength(0);
    expect(last.messages[0]!.ack).toHaveBeenCalled();
  });

  it("retries, with a growing delay, when the database fails; nothing is half written", async () => {
    runningFor(ada, 2);
    setFailNext(true);
    const first = fakeBatch(IMPORT_QUEUE_NAME, messagesFor(ada, adaOrg, 2), 1);
    await consumeImports(first.batch, deps());
    expect(first.messages[0]!.retry).toHaveBeenCalledWith({ delaySeconds: 10 });
    expect(first.messages[0]!.ack).not.toHaveBeenCalled();
    expect(wire.at(-1)?.text).toBe("ROLLBACK");
    expect([1, 2, 3, 4, 5].map(retryDelay)).toEqual([10, 20, 40, 60, 60]);
  });

  it("logs the event, never the rows or the database's own error text", async () => {
    runningFor(ada, 2);
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    setFailNext(true);
    await consumeImports(fakeBatch(IMPORT_QUEUE_NAME, messagesFor(ada, adaOrg, 2)).batch, deps());
    runningFor(ada, 2);
    await consumeImports(fakeBatch(IMPORT_QUEUE_NAME, messagesFor(ada, adaOrg, 2)).batch, deps());
    const all = JSON.stringify([...log.mock.calls, ...error.mock.calls]);
    expect(all).toContain("import_batch");
    expect(all).not.toMatch(/hunter2|ep-secret-host|cells/);
  });

  it("records the rows of a dead-lettered message as failed, even for a person who has since been demoted", async () => {
    runningFor(ada, 2);
    await setRole(ada, "member");
    const { batch, messages } = fakeBatch(IMPORT_DLQ_NAME, messagesFor(ada, adaOrg, 2));
    await consumeImports(batch, deps());
    const rows = calls.filter((c) => c.text.includes("INSERT INTO import_rows"));
    expect(rows.map((c) => [c.params[1], c.params[2], c.params[4]])).toEqual([[2, "failed", GAVE_UP], [3, "failed", GAVE_UP]]);
    expect(orderInserts()).toHaveLength(0);
    expect(messages[0]!.ack).toHaveBeenCalled();
  });
});

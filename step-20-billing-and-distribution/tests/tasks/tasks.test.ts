// MCP Tasks through the whole Worker (step 14): the tool that returns a task, tasks/get, tasks/update and
// tasks/cancel over real JSON-RPC, and the Workflow's confirmation wait for a large report. The sales report
// Workflow itself is tested in tests/reports; the SQL on Postgres in tests/reports/reports.test.ts.
import { env, exports } from "cloudflare:workers";
import { introspectWorkflowInstance, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_EVENT, CONFIRM_EVENT, NOTE_BAD_CONFIRMATION, NOTE_CANCELLED, NOTE_CONFIRM_EXPIRED, NOTE_DECLINED, NOTE_STARTER_GONE, NOTE_WRONG_ANSWERER, largeReportLimit } from "../../src/report-workflow";
import { emptyTotals, type PagePartial, type ReportRecord, type ReportSummary } from "../../src/reports";
import { CONFIRM_KEY, iso, POLL_INTERVAL_MS, TASK_TTL_MS, taskFromReport } from "../../src/tasks";
import { tenantObjectName } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import { signUpAndConnect, type Person } from "../../test/workers/helpers";
import { calls, reportStub, setFailNext, wire } from "../../test/workers/stub-sql";
import { rpc } from "./rpc";

void exports;
const ID = "66666666-6666-4666-8666-666666666666";
let ada: Person; // owner of her own company: an admin
let bob: Person; // a member
let adaOrg: string;
const orgOf = async (p: Person) => String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(p.userId).first<{ id: string }>())?.id);
const setRole = (p: Person, role: string) => env.DB.prepare('UPDATE member SET role = ?2 WHERE "userId" = ?1').bind(p.userId, role).run();

beforeAll(async () => {
  ada = await signUpAndConnect("ada-task@example.com", "Ada Task");
  bob = await signUpAndConnect("bob-task@example.com", "Bob Task");
  adaOrg = await orgOf(ada);
}, 60_000);

beforeEach(async () => {
  calls.length = 0;
  wire.length = 0;
  setFailNext(false);
  reportStub.row = null;
  await runInDurableObject(userStateFor(env.USER_STATE, tenantObjectName({ orgId: adaOrg, userId: ada.userId })), async (_i, state) => void (await state.storage.deleteAll()));
  await setRole(ada, "owner");
  await setRole(bob, "member");
});
afterEach(() => vi.restoreAllMocks());

const record = (over: Partial<ReportRecord> = {}): ReportRecord => ({
  report_id: ID, status: "running", stage: "reading orders (page 2 of about 4)", pages_read: 2, order_count: 1800, year: 2026, note: null, requested_by: ada.userId,
  created_at: "2026-12-05 09:00:00.123456+00", updated_at: "2026-12-05 09:01:00+00", published_at: null, summary: null, ...over,
});
const setRow = (over: Partial<ReportRecord> = {}) => void (reportStub.row = record(over) as unknown as Record<string, unknown>);
const instance = () => ({ status: vi.fn(async () => ({ status: "waiting" })), sendEvent: vi.fn(async () => undefined), terminate: vi.fn(async () => undefined) });
const SUMMARY: ReportSummary = { year: 2026, orders: 3, units: 9, revenue: 90, by_month: [], top_products: [{ product_id: 1, name: "Rice 5kg", units: 9, revenue: 90 }], top_customers: [] };

describe("the task, in task words", () => {
  it("maps each report status to one task status", () => {
    expect(taskFromReport(record())).toMatchObject({ resultType: "complete", taskId: ID, status: "working", statusMessage: "reading orders (page 2 of about 4)", ttlMs: TASK_TTL_MS, pollIntervalMs: POLL_INTERVAL_MS });
    expect(taskFromReport(record({ status: "pending_approval" }))).toMatchObject({ status: "working", statusMessage: expect.stringContaining("approve_report") });
    expect(taskFromReport(record({ status: "published", summary: SUMMARY }))).toMatchObject({ status: "completed", result: { structuredContent: { report_id: ID, summary: { orders: 3 } } } });
    expect(taskFromReport(record({ status: "cancelled", note: NOTE_CANCELLED }))).toMatchObject({ status: "cancelled", statusMessage: NOTE_CANCELLED });
    for (const status of ["refused", "expired", "failed"] as const) expect(taskFromReport(record({ status, note: "why" }))).toMatchObject({ status: "failed", error: { code: -32603, message: "why" } });
    const ask = taskFromReport(record({ status: "needs_confirmation", order_count: 1800 }));
    expect(ask.status).toBe("input_required");
    expect(ask.inputRequests?.[CONFIRM_KEY]).toMatchObject({ method: "elicitation/create", params: { mode: "form", message: expect.stringContaining("1800 orders"), requestedSchema: { required: ["confirm"] } } });
  });

  it("carries only numbers and the server's own sentences, never data text", () => {
    const task = JSON.stringify(taskFromReport(record({ status: "needs_confirmation" })));
    expect(task).not.toContain(ada.userId);
    expect(JSON.stringify(taskFromReport(record({ status: "failed", note: null })))).toContain("did not finish");
  });

  it("writes timestamps as ISO 8601 from what Postgres prints", () => {
    expect(iso("2026-12-05 09:00:00.123456+00")).toBe("2026-12-05T09:00:00.123Z");
    expect(iso("2026-12-05 14:00:00+05")).toBe("2026-12-05T09:00:00.000Z");
    expect(iso("nonsense")).toBe("1970-01-01T00:00:00.000Z");
  });
});

describe("starting a task", () => {
  it("declares the Tasks extension at discovery", async () => {
    const r = await rpc(ada, "server/discover", {});
    expect((r.json.result as { capabilities: { extensions: Record<string, unknown> } }).capabilities.extensions).toMatchObject({ "io.modelcontextprotocol/tasks": {} });
  });

  it("returns a task handle at once to a client that supports Tasks, and starts the Workflow as a task", async () => {
    const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as never);
    const r = await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } });
    expect(r.json.result).toMatchObject({ resultType: "task", status: "working", ttlMs: TASK_TTL_MS, pollIntervalMs: POLL_INTERVAL_MS });
    const taskId = String(r.json.result?.taskId);
    expect(taskId).toMatch(/^[0-9a-f-]{36}$/);
    expect(create).toHaveBeenCalledWith({ id: taskId, params: { envelope: { orgId: adaOrg, userId: ada.userId, requestId: expect.any(String) }, year: 2026, asTask: true } });
    // The run is on record, owned by the caller, before the handle is returned: tasks/get would already succeed.
    const insert = calls.find((c) => c.text.includes("INSERT INTO sales_reports"));
    expect(insert).toMatchObject({ org: adaOrg });
    expect(insert?.params).toEqual([taskId, ada.userId, 2026]);
    expect((await rpc(ada, "tasks/get", { taskId })).json.result).toMatchObject({ status: "working" });
  });

  it("gives a client without Tasks a plain result that points at the step 13 tools, and never asks it to confirm", async () => {
    const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as never);
    const r = await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, { tasks: false });
    expect(r.json.result).toMatchObject({ resultType: "complete", structuredContent: { status: "running" } });
    expect(JSON.stringify(r.json.result)).toContain("get_report_status");
    expect((create.mock.calls[0]![0] as { params: Record<string, unknown> }).params).not.toHaveProperty("asTask");
  });

  it("refuses a future year without starting anything", async () => {
    const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as never);
    const r = await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: new Date().getUTCFullYear() + 1 } });
    expect(r.json.result).toMatchObject({ isError: true });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("tasks/get", () => {
  it("returns the task for its starter, and for an admin of the company", async () => {
    setRow();
    expect((await rpc(ada, "tasks/get", { taskId: ID })).json.result).toMatchObject({ resultType: "complete", taskId: ID, status: "working", createdAt: "2026-12-05T09:00:00.123Z" });
    setRow({ requested_by: "someone-else" });
    expect((await rpc(ada, "tasks/get", { taskId: ID })).json.result).toMatchObject({ status: "working" }); // ada is an admin
    expect(wire.some((c) => /READ ONLY/.test(c.text))).toBe(true);
  });

  it("returns the finished report inside the completed task", async () => {
    setRow({ status: "published", summary: SUMMARY, published_at: "2026-12-05 10:00:00+00" });
    const r = (await rpc(ada, "tasks/get", { taskId: ID })).json.result as { status: string; result: { content: { text: string }[]; structuredContent: { summary: { revenue: number } } } };
    expect(r.status).toBe("completed");
    expect(r.result.structuredContent.summary.revenue).toBe(90);
    expect(r.result.content[0]?.text).toContain("Rice 5kg");
  });

  it("asks the starter the confirmation question when the task needs input", async () => {
    setRow({ status: "needs_confirmation" });
    const r = (await rpc(ada, "tasks/get", { taskId: ID })).json.result as { status: string; inputRequests: Record<string, { method: string }> };
    expect(r.status).toBe("input_required");
    expect(Object.keys(r.inputRequests)).toEqual([CONFIRM_KEY]);
  });

  it("answers a task of another member, a missing task and a malformed id the same way: unknown", async () => {
    setRow({ requested_by: ada.userId });
    const other = await rpc(bob, "tasks/get", { taskId: ID }); // bob is a plain member and did not start it
    const missing = await rpc(bob, "tasks/get", { taskId: "77777777-7777-4777-8777-777777777777" });
    const malformed = await rpc(bob, "tasks/get", { taskId: "x' OR '1'='1" });
    for (const r of [other, missing, malformed]) expect(r.json.error).toMatchObject({ code: -32602, message: "Unknown task." });
  });
});

describe("tasks/update", () => {
  const answer = (action: string, confirm?: boolean) => ({ [CONFIRM_KEY]: { action, ...(confirm === undefined ? {} : { content: { confirm } }) } });

  it("sends the starter's yes or no to the waiting run, naming the VERIFIED caller", async () => {
    setRow({ status: "needs_confirmation" });
    const inst = instance();
    vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(inst as never);
    expect((await rpc(ada, "tasks/update", { taskId: ID, inputResponses: answer("accept", true) })).json.result).toMatchObject({ resultType: "complete" });
    expect(inst.sendEvent).toHaveBeenLastCalledWith({ type: CONFIRM_EVENT, payload: { userId: ada.userId, confirm: true } });
    await rpc(ada, "tasks/update", { taskId: ID, inputResponses: answer("accept", false) });
    expect(inst.sendEvent).toHaveBeenLastCalledWith({ type: CONFIRM_EVENT, payload: { userId: ada.userId, confirm: false } });
    await rpc(ada, "tasks/update", { taskId: ID, inputResponses: answer("decline") });
    expect(inst.sendEvent).toHaveBeenLastCalledWith({ type: CONFIRM_EVENT, payload: { userId: ada.userId, confirm: false } });
  });

  it("takes no answer from anyone but the starter, not even an admin of the company", async () => {
    setRow({ status: "needs_confirmation", requested_by: bob.userId });
    const get = vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(instance() as never);
    const r = await rpc(ada, "tasks/update", { taskId: ID, inputResponses: answer("accept", true) }); // ada is an admin, bob started it
    expect(r.json.error).toMatchObject({ code: -32602, message: "Unknown task." });
    expect(get).not.toHaveBeenCalled();
  });

  it("ignores answers that are not outstanding: a wrong key, a task not waiting, a malformed answer", async () => {
    const inst = instance();
    vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(inst as never);
    setRow({ status: "needs_confirmation" });
    expect((await rpc(ada, "tasks/update", { taskId: ID, inputResponses: { "some-other-key": { action: "accept", content: { confirm: true } } } })).json.result).toMatchObject({ resultType: "complete" });
    expect((await rpc(ada, "tasks/update", { taskId: ID, inputResponses: { [CONFIRM_KEY]: { action: "maybe" } } })).json.result).toMatchObject({ resultType: "complete" });
    setRow({ status: "running" });
    expect((await rpc(ada, "tasks/update", { taskId: ID, inputResponses: answer("accept", true) })).json.result).toMatchObject({ resultType: "complete" });
    expect(inst.sendEvent).not.toHaveBeenCalled();
  });

  it("counts as a write: over the limit it is refused and nothing is sent", async () => {
    setRow({ status: "needs_confirmation" });
    const inst = instance();
    vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(inst as never);
    for (let i = 0; i < 20; i++) await userStateFor(env.USER_STATE, tenantObjectName({ orgId: adaOrg, userId: ada.userId })).checkRate(20, 60_000);
    const r = await rpc(ada, "tasks/update", { taskId: ID, inputResponses: answer("accept", true) });
    expect(r.json.error?.message).toContain("Too many changes");
    expect(inst.sendEvent).not.toHaveBeenCalled();
  });
});

describe("tasks/cancel", () => {
  it("terminates the Workflow run and marks the task cancelled", async () => {
    setRow();
    const inst = instance();
    const get = vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(inst as never);
    expect((await rpc(ada, "tasks/cancel", { taskId: ID })).json.result).toMatchObject({ resultType: "complete" });
    expect(get).toHaveBeenCalledWith(ID);
    expect(inst.terminate).toHaveBeenCalledTimes(1);
    const close = calls.find((c) => c.text.includes("UPDATE sales_reports") && c.params[1] === "cancelled");
    expect(close).toMatchObject({ org: adaOrg });
    expect(close?.params).toEqual([ID, "cancelled", NOTE_CANCELLED]);
  });

  it("still marks it cancelled when the run could not be terminated (already gone)", async () => {
    setRow({ status: "needs_confirmation" });
    const inst = instance();
    inst.terminate.mockRejectedValue(new Error("instance.not_found"));
    vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(inst as never);
    expect((await rpc(ada, "tasks/cancel", { taskId: ID })).json.result).toMatchObject({ resultType: "complete" });
    expect(calls.some((c) => c.text.includes("UPDATE sales_reports") && c.params[1] === "cancelled")).toBe(true);
  });

  it("leaves a finished task as it ended", async () => {
    const inst = instance();
    vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(inst as never);
    for (const status of ["published", "failed", "cancelled", "refused", "expired"] as const) {
      setRow({ status, summary: status === "published" ? SUMMARY : null });
      expect((await rpc(ada, "tasks/cancel", { taskId: ID })).json.result).toMatchObject({ resultType: "complete" });
    }
    expect(inst.terminate).not.toHaveBeenCalled();
    expect(calls.some((c) => c.text.includes("UPDATE sales_reports"))).toBe(false);
  });

  it("refuses a task that is not the caller's, and terminates nothing", async () => {
    setRow({ requested_by: ada.userId });
    const inst = instance();
    const get = vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(inst as never);
    const r = await rpc(bob, "tasks/cancel", { taskId: ID }); // bob is a plain member and did not start it
    expect(r.json.error).toMatchObject({ code: -32602, message: "Unknown task." });
    expect(get).not.toHaveBeenCalled();
    expect(inst.terminate).not.toHaveBeenCalled();
    reportStub.row = null; // another company's task: row-level security shows company A nothing
    expect((await rpc(ada, "tasks/cancel", { taskId: ID })).json.error).toMatchObject({ code: -32602, message: "Unknown task." });
    expect(inst.terminate).not.toHaveBeenCalled();
  });
});

// ---- the Workflow's confirmation wait -------------------------------------------------------

const page = (nextCursor: number | null): PagePartial => ({ ...emptyTotals(), orders: 3, nextCursor });
const params = (starter: Person, org: string, asTask = true) => ({ envelope: { orgId: org, userId: starter.userId, requestId: "req-wf" }, year: 2026, asTask });
const writes = (status: string) => calls.filter((c) => c.text.includes("UPDATE sales_reports") && (c.text.includes(`SET status = '${status}'`) || c.params[1] === status));
const LARGE = 99_999;

/** Mocks everything after the confirmation, so a test can focus on the confirmation itself. */
async function baseline(m: { mockStepResult(step: { name: string }, value: unknown): Promise<void>; mockEvent(e: { type: string; payload: unknown }): Promise<void> }, count: number) {
  await m.mockStepResult({ name: "count-orders" }, count);
  await m.mockStepResult({ name: "read-page-1" }, page(null));
  await m.mockStepResult({ name: "compute-summary" }, SUMMARY);
}

describe("a large report asks first", () => {
  it("waits as input_required, continues when the starter says yes, and then publishes after approval", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await baseline(m, LARGE);
      await m.mockEvent({ type: CONFIRM_EVENT, payload: { userId: ada.userId, confirm: true } });
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: ada.userId } });
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg) });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "published" });
    expect(writes("needs_confirmation")).toHaveLength(1);
    expect(calls.some((c) => c.text.includes("SET status = 'running'"))).toBe(true); // back to running after the yes
  });

  it("cancels when the starter says no", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await baseline(m, LARGE);
      await m.mockEvent({ type: CONFIRM_EVENT, payload: { userId: ada.userId, confirm: false } });
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg) });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "cancelled", note: NOTE_DECLINED });
    expect(writes("cancelled")[0]?.params).toEqual([id, "cancelled", NOTE_DECLINED]);
    expect(writes("pending_approval")).toHaveLength(0); // nothing was read or saved
  });

  it("cancels, with a clear reason, a task whose starter was removed while it waited", async () => {
    const id = crypto.randomUUID();
    const bobOrg = await orgOf(bob);
    await setRole(bob, "owner");
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => baseline(m, LARGE));
    await env.SALES_REPORT.create({ id, params: params(bob, bobOrg) });
    await run.waitForStepResult({ name: "ask-confirmation" });
    await env.DB.prepare('DELETE FROM member WHERE "userId" = ?1').bind(bob.userId).run(); // removed while the question was open
    try {
      await run.modify(async (m) => m.mockEvent({ type: CONFIRM_EVENT, payload: { userId: bob.userId, confirm: true } }));
      await run.waitForStatus("complete");
      expect(await run.getOutput()).toEqual({ status: "cancelled", note: NOTE_STARTER_GONE });
      expect(writes("pending_approval")).toHaveLength(0);
    } finally {
      await env.DB.prepare('INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?1, ?2, ?3, \'member\', ?4)').bind(crypto.randomUUID(), bobOrg, bob.userId, new Date().toISOString()).run();
    }
  });

  it("does not take the answer of anyone but the starter, nor an answer that is not valid", async () => {
    const wrong = crypto.randomUUID();
    await using r1 = await introspectWorkflowInstance(env.SALES_REPORT, wrong);
    await r1.modify(async (m) => {
      await baseline(m, LARGE);
      await m.mockEvent({ type: CONFIRM_EVENT, payload: { userId: bob.userId, confirm: true } }); // bob, not ada, who started it
    });
    await env.SALES_REPORT.create({ id: wrong, params: params(ada, adaOrg) });
    await r1.waitForStatus("complete");
    expect(await r1.getOutput()).toEqual({ status: "cancelled", note: NOTE_WRONG_ANSWERER });

    const bad = crypto.randomUUID();
    await using r2 = await introspectWorkflowInstance(env.SALES_REPORT, bad);
    await r2.modify(async (m) => {
      await baseline(m, LARGE);
      await m.mockEvent({ type: CONFIRM_EVENT, payload: { yes: "please" } });
    });
    await env.SALES_REPORT.create({ id: bad, params: params(ada, adaOrg) });
    await r2.waitForStatus("complete");
    expect(await r2.getOutput()).toEqual({ status: "cancelled", note: NOTE_BAD_CONFIRMATION });
  });

  it("expires when nobody answers in time", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await baseline(m, LARGE);
      await m.forceEventTimeout({ name: "wait-for-confirmation" });
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg) });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "expired", note: NOTE_CONFIRM_EXPIRED });
  });

  it("does not ask for a small report, or for a run that is not a task", async () => {
    for (const [count, asTask] of [[10, true], [LARGE, false]] as const) {
      const id = crypto.randomUUID();
      await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
      await run.modify(async (m) => {
        await baseline(m, count);
        await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: ada.userId } });
      });
      await env.SALES_REPORT.create({ id, params: params(ada, adaOrg, asTask) });
      await run.waitForStatus("complete");
      expect(await run.getOutput()).toEqual({ status: "published" });
    }
    expect(writes("needs_confirmation")).toHaveLength(0);
  });

  it("reports progress as 'page N of about M' from the order count, and the limit is a setting", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await m.mockStepResult({ name: "count-orders" }, 1200);
      await m.mockStepResult({ name: "compute-summary" }, SUMMARY);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: ada.userId } });
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg, false) });
    await run.waitForStatus("complete");
    expect(calls.some((c) => c.text.includes("SET stage") && c.params[1] === "reading orders (page 1 of about 3)")).toBe(true);
    expect([largeReportLimit({}), largeReportLimit({ LARGE_REPORT_ORDERS: "10" }), largeReportLimit({ LARGE_REPORT_ORDERS: "0" }), largeReportLimit({ LARGE_REPORT_ORDERS: "abc" })]).toEqual([5000, 10, 5000, 5000]);
  });
});

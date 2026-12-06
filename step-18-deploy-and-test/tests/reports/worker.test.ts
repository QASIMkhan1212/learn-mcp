// The sales report through the whole Worker: the three tools, and the REAL Workflow running in the
// Workers test runtime (steps mocked where the SQL is not the point; the SQL itself is tested on
// Postgres in reports.test.ts). Behavior of Cloudflare's production Workflows engine is not tested here.
import { env, exports } from "cloudflare:workers";
import { introspectWorkflowInstance, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_EVENT, NOTE_APPROVER_NOT_ADMIN, NOTE_BAD_APPROVAL, NOTE_EXPIRED, NOTE_FAILED, NOTE_STARTER_GONE } from "../../src/report-workflow";
import { emptyTotals, type PagePartial, type ReportSummary } from "../../src/reports";
import { tenantObjectName } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import { connectAs, signUpAndConnect, type Person, callConfirmed } from "../../test/workers/helpers";
import { calls, reportStub, setFailNext, wire } from "../../test/workers/stub-sql";

void exports;
const text = (r: { content?: unknown }) => JSON.stringify(r.content);
const out = <T>(r: { structuredContent?: unknown }) => r.structuredContent as T;
const tool = async (p: Person, name: string, args: Record<string, unknown> = {}) => callConfirmed(await connectAs(p), name, args);

let ada: Person; // owner of her own company: an admin
let bob: Person; // a plain member of his own company
let xena: Person; // another company
let adaOrg: string;
let xenaOrg: string;
const orgOf = async (p: Person) => String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(p.userId).first<{ id: string }>())?.id);
const setRole = (p: Person, role: string) => env.DB.prepare('UPDATE member SET role = ?2 WHERE "userId" = ?1').bind(p.userId, role).run();

beforeAll(async () => {
  ada = await signUpAndConnect("ada-report@example.com", "Ada Report");
  bob = await signUpAndConnect("bob-report@example.com", "Bob Report");
  xena = await signUpAndConnect("xena-report@example.com", "Xena Report");
  adaOrg = await orgOf(ada);
  xenaOrg = await orgOf(xena);
}, 60_000);

beforeEach(async () => {
  calls.length = 0;
  wire.length = 0;
  setFailNext(false);
  reportStub.row = null;
  await runInDurableObject(userStateFor(env.USER_STATE, tenantObjectName({ orgId: adaOrg, userId: ada.userId })), async (_i, state) => void (await state.storage.deleteAll()));
  await setRole(ada, "owner");
  await setRole(bob, "owner"); // bob owns his own company (so he can sign in) ...
});
afterEach(() => vi.restoreAllMocks());

const ID = "44444444-4444-4444-8444-444444444444";
const record = (over: Record<string, unknown> = {}) => ({ report_id: ID, status: "pending_approval", stage: "waiting for approval", pages_read: 1, year: 2026, note: null, requested_by: ada.userId, created_at: "2026-12-05", published_at: null, summary: { year: 2026, orders: 3, units: 9, revenue: 90, by_month: [], top_products: [{ name: "Rice 5kg" }], top_customers: [] }, ...over });
const fakeInstance = (status = "waiting") => ({ status: vi.fn(async () => ({ status })), sendEvent: vi.fn(async () => undefined) });
const writesToReports = () => calls.filter((c) => /^\s*(UPDATE|INSERT INTO) sales_reports/.test(c.text));

describe("start_sales_report", () => {
  it("records the owner, then starts a Workflow whose params carry the verified tenant envelope", async () => {
    const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as never);
    const result = await tool(ada, "start_sales_report", { year: 2026 });
    expect(result.isError).toBeFalsy();
    const body = out<{ report_id: string; year: number; status: string }>(result);
    expect(body).toMatchObject({ year: 2026, status: "running" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toEqual({ id: body.report_id, params: { envelope: { orgId: adaOrg, userId: ada.userId, requestId: expect.any(String) }, year: 2026 } });
    const insert = calls.find((c) => c.text.includes("INSERT INTO sales_reports"));
    expect(insert).toMatchObject({ org: adaOrg });
    expect(insert?.params).toEqual([body.report_id, ada.userId, 2026]);
    expect(wire.at(-1)?.text).toBe("COMMIT"); // committed before the Workflow was started
  });

  it("takes only the year: no company or user can be named", async () => {
    const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as never);
    await tool(ada, "start_sales_report", { year: 2026, org_id: xenaOrg, user_id: xena.userId }).catch(() => undefined);
    expect((create.mock.calls[0]![0] as { params: { envelope: { orgId: string } } }).params.envelope.orgId).toBe(adaOrg);
  });

  it("refuses a future year without starting anything, and says so when the Workflow cannot start", async () => {
    const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as never);
    expect((await tool(ada, "start_sales_report", { year: new Date().getUTCFullYear() + 1 })).isError).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(writesToReports()).toHaveLength(0);
    create.mockRejectedValue(Object.assign(new Error("workflows down at w.internal"), { name: "WorkflowError" }));
    const failed = await tool(ada, "start_sales_report", { year: 2026 });
    expect(failed.isError).toBe(true);
    expect(text(failed)).not.toContain("w.internal");
    expect(calls.some((c) => c.text.includes("UPDATE sales_reports") && c.params.includes("failed"))).toBe(true);
  });

  it("counts against the write limit", async () => {
    vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as never);
    for (let i = 0; i < 20; i++) await tool(ada, "start_sales_report", { year: 2026 });
    const refused = await tool(ada, "start_sales_report", { year: 2026 });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Too many changes");
  });
});

describe("get_report_status", () => {
  it("shows the starter their report with the Workflow's own state and a short summary", async () => {
    reportStub.row = record();
    const get = vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(fakeInstance("waiting") as never);
    const r = await tool(ada, "get_report_status", { report_id: ID });
    expect(r.isError, text(r)).toBeFalsy();
    expect(out<{ report: { status: string }; workflow_status: string }>(r)).toMatchObject({ report: { status: "pending_approval" }, workflow_status: "waiting" });
    expect(text(r)).toContain("Rice 5kg");
    expect(text(r)).toContain("approve_report");
    expect(get).toHaveBeenCalledWith(ID);
    expect(wire.some((c) => /READ ONLY/.test(c.text))).toBe(true);
  });

  it("does not show a run to another member of the company, nor to another company: the same answer as a missing run", async () => {
    reportStub.row = record({ requested_by: xena.userId });
    const get = vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(fakeInstance() as never);
    await setRole(bob, "member"); // a plain member (of bob's own company, so the stub sees a non-admin)
    const other = await tool(bob, "get_report_status", { report_id: ID });
    const missing = await tool(bob, "get_report_status", { report_id: "55555555-5555-4555-8555-555555555555" });
    expect(other.isError).toBe(true);
    expect(text(other)).toBe(text(missing));
    expect(get).not.toHaveBeenCalled(); // the Workflow is only asked about AFTER ownership is settled
  });

  it("lets an admin see a report another member of the company started", async () => {
    reportStub.row = record({ requested_by: "someone-else" });
    vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(fakeInstance() as never);
    expect((await tool(ada, "get_report_status", { report_id: ID })).isError).toBeFalsy();
  });

  it("still answers when the Workflow cannot be reached, and rejects an id that is not a UUID", async () => {
    reportStub.row = record();
    vi.spyOn(env.SALES_REPORT, "get").mockRejectedValue(new Error("gone"));
    const r = await tool(ada, "get_report_status", { report_id: ID });
    expect(out<{ workflow_status: string | null }>(r).workflow_status).toBeNull();
    const bad = await tool(ada, "get_report_status", { report_id: "x' OR 1=1" }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
    expect(bad.isError).toBe(true);
  });
});

describe("approve_report", () => {
  it("sends the approval event, naming the VERIFIED caller as the approver", async () => {
    reportStub.row = record();
    const instance = fakeInstance();
    vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(instance as never);
    const r = await tool(ada, "approve_report", { report_id: ID, approverId: "someone-else" }).catch(() => undefined);
    expect(r?.isError).toBeFalsy();
    expect(instance.sendEvent).toHaveBeenCalledWith({ type: APPROVAL_EVENT, payload: { approverId: ada.userId } });
  });

  it("is for admins only: a member is refused and nothing is sent", async () => {
    await setRole(bob, "member");
    reportStub.row = record({ requested_by: bob.userId });
    const get = vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(fakeInstance() as never);
    const r = await tool(bob, "approve_report", { report_id: ID });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("only company admins");
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses a report that is not waiting, a report of another company, and a missing one", async () => {
    const get = vi.spyOn(env.SALES_REPORT, "get").mockResolvedValue(fakeInstance() as never);
    reportStub.row = record({ status: "running" });
    expect(text(await tool(ada, "approve_report", { report_id: ID }))).toContain("not pending_approval");
    reportStub.row = record({ status: "published" });
    expect((await tool(ada, "approve_report", { report_id: ID })).isError).toBe(true);
    reportStub.row = null; // company A's RLS shows no such report
    expect(text(await tool(ada, "approve_report", { report_id: ID }))).toContain("No report");
    expect(get).not.toHaveBeenCalled();
  });

  it("says so, without internals, when the event cannot be sent", async () => {
    reportStub.row = record();
    vi.spyOn(env.SALES_REPORT, "get").mockRejectedValue(Object.assign(new Error("boom at wf.internal"), { name: "WorkflowError" }));
    const r = await tool(ada, "approve_report", { report_id: ID });
    expect(r.isError).toBe(true);
    expect(text(r)).not.toContain("wf.internal");
  });
});

// ---- the real Workflow --------------------------------------------------------------------

const SUMMARY: ReportSummary = { year: 2026, orders: 3, units: 9, revenue: 90, by_month: [], top_products: [], top_customers: [] };
const page = (nextCursor: number | null): PagePartial => ({ ...emptyTotals(), orders: 3, nextCursor });
const params = (starter: Person, org: string) => ({ envelope: { orgId: org, userId: starter.userId, requestId: "req-wf" }, year: 2026 });
/** The writes of one kind: saving and publishing name their status in the SQL; refusing, expiring and failing pass it as a value. */
const reportWrites = (status: string) =>
  calls.filter((c) => c.text.includes("UPDATE sales_reports") && (c.text.includes(`SET status = '${status}'`) || c.params[1] === status));

describe("the Workflow", () => {
  it("reads the pages, saves the report, waits for approval, and publishes", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await m.mockStepResult({ name: "read-page-1" }, page(500));
      await m.mockStepResult({ name: "read-page-2" }, page(null));
      await m.mockStepResult({ name: "compute-summary" }, SUMMARY);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: ada.userId } });
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg) });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "published" });
    const save = reportWrites("pending_approval");
    expect(save).toHaveLength(1);
    expect(save[0]).toMatchObject({ org: adaOrg });
    expect(save[0]?.params[0]).toBe(id); // the report id IS the instance id
    const publish = reportWrites("published");
    expect(publish).toHaveLength(1);
    expect(publish[0]?.params).toEqual([id, ada.userId]);
    expect(publish[0]?.org).toBe(adaOrg);
  });

  it("refuses to publish when the approver was demoted after approving (the role is read at publish time)", async () => {
    const id = crypto.randomUUID();
    await setRole(bob, "admin");
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await m.mockStepResult({ name: "read-page-1" }, page(null));
      await m.mockStepResult({ name: "compute-summary" }, SUMMARY);
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg) });
    await run.waitForStepResult({ name: "save-report" }); // finished, now waiting for an admin
    await setRole(bob, "member"); // bob approved as an admin, then lost the role before the job woke up
    await run.modify(async (m) => m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: bob.userId } }));
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "refused", note: NOTE_APPROVER_NOT_ADMIN });
    expect(reportWrites("published")).toHaveLength(0);
    expect(reportWrites("refused")[0]?.params).toEqual([id, "refused", NOTE_APPROVER_NOT_ADMIN]);
  });

  it("refuses when the person who started the report was removed while it waited", async () => {
    const id = crypto.randomUUID();
    const bobOrg = await orgOf(bob);
    await setRole(bob, "admin");
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await m.mockStepResult({ name: "read-page-1" }, page(null));
      await m.mockStepResult({ name: "compute-summary" }, SUMMARY);
    });
    await env.SALES_REPORT.create({ id, params: params(bob, bobOrg) });
    await run.waitForStepResult({ name: "save-report" });
    await env.DB.prepare('DELETE FROM member WHERE "userId" = ?1').bind(bob.userId).run();
    try {
      await run.modify(async (m) => m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: ada.userId } }));
      await run.waitForStatus("complete");
      expect(await run.getOutput()).toEqual({ status: "refused", note: NOTE_STARTER_GONE });
      expect(reportWrites("published")).toHaveLength(0);
    } finally {
      await env.DB.prepare('INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?1, ?2, ?3, \'owner\', ?4)').bind(crypto.randomUUID(), bobOrg, bob.userId, new Date().toISOString()).run();
    }
  });

  it("stops at once, reading nothing, when the starter is no longer a member at the start", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await env.SALES_REPORT.create({ id, params: { envelope: { orgId: adaOrg, userId: "user-who-left", requestId: "r" }, year: 2026 } });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "refused", note: NOTE_STARTER_GONE });
    expect(calls.some((c) => c.text.includes("FROM orders"))).toBe(false);
  });

  it("will not accept an approval for a company the run does not belong to: the approver must be an admin of THAT company", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await m.mockStepResult({ name: "read-page-1" }, page(null));
      await m.mockStepResult({ name: "compute-summary" }, SUMMARY);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: xena.userId } }); // an admin, but of another company
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg) });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "refused", note: NOTE_APPROVER_NOT_ADMIN });
    expect(reportWrites("published")).toHaveLength(0);
    void xenaOrg;
  });

  it("refuses an approval with no valid approver, and expires when nobody approves in time", async () => {
    const bad = crypto.randomUUID();
    await using r1 = await introspectWorkflowInstance(env.SALES_REPORT, bad);
    await r1.modify(async (m) => {
      await m.mockStepResult({ name: "read-page-1" }, page(null));
      await m.mockStepResult({ name: "compute-summary" }, SUMMARY);
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { nope: true } });
    });
    await env.SALES_REPORT.create({ id: bad, params: params(ada, adaOrg) });
    await r1.waitForStatus("complete");
    expect(await r1.getOutput()).toEqual({ status: "refused", note: NOTE_BAD_APPROVAL });

    const late = crypto.randomUUID();
    await using r2 = await introspectWorkflowInstance(env.SALES_REPORT, late);
    await r2.modify(async (m) => {
      await m.mockStepResult({ name: "read-page-1" }, page(null));
      await m.mockStepResult({ name: "compute-summary" }, SUMMARY);
      await m.forceEventTimeout({ name: "wait-for-approval" });
    });
    await env.SALES_REPORT.create({ id: late, params: params(ada, adaOrg) });
    await r2.waitForStatus("complete");
    expect(await r2.getOutput()).toEqual({ status: "expired", note: NOTE_EXPIRED });
    expect(reportWrites("expired")).toHaveLength(1);
  });

  it("retries a step that fails, then carries on", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepResult({ name: "read-page-1" }, page(null));
      await m.mockStepError({ name: "compute-summary" }, new Error("Neon unreachable"), 2); // fails twice, then the real step runs
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: ada.userId } });
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg) });
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "published" });
  });

  it("records a failure, and ends as errored, when a step keeps failing", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await run.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read-page-1" }, new Error("Neon unreachable"));
    });
    await env.SALES_REPORT.create({ id, params: params(ada, adaOrg) });
    await run.waitForStatus("errored");
    expect(reportWrites("failed")[0]?.params).toEqual([id, "failed", NOTE_FAILED]);
    expect(reportWrites("published")).toHaveLength(0);
  });

  it("will not run without a valid tenant envelope, and touches no data", async () => {
    const id = crypto.randomUUID();
    await using run = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await env.SALES_REPORT.create({ id, params: { year: 2026 } as never });
    await run.waitForStatus("errored");
    expect(wire).toHaveLength(0);
  });
});

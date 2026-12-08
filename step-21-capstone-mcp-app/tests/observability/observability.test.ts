// Observability (step 17): what the logs and spans of one tool call contain, and what they must never contain.
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { span, tracedConnect } from "../../src/telemetry";
import { connectAs, signUpAndConnect, type Person } from "../../test/workers/helpers";
import { calls, setFailNext, wire } from "../../test/workers/stub-sql";

void exports;
let ada: Person;
let adaOrg: string;
let lines: Record<string, unknown>[];

beforeAll(async () => {
  ada = await signUpAndConnect("ada-observe@example.com", "Ada Observe");
  adaOrg = String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(ada.userId).first<{ id: string }>())?.id);
}, 60_000);

beforeEach(() => {
  calls.length = 0;
  wire.length = 0;
  setFailNext(false);
  lines = [];
  for (const m of ["log", "error"] as const)
    vi.spyOn(console, m).mockImplementation((line: unknown) => {
      try {
        lines.push(JSON.parse(String(line)));
      } catch {
        // not a structured line
      }
    });
});
afterEach(() => vi.restoreAllMocks());

describe("one tool call, as data", () => {
  it("is one tool_call line plus a db.transaction span, with the same requestId, company and person", async () => {
    await (await connectAs(ada)).callTool({ name: "list_products", arguments: {} });
    const call = lines.find((l) => l.event === "tool_call");
    const db = lines.find((l) => l.event === "span" && l.name === "db.transaction");
    expect(call).toMatchObject({ tool: "list_products", outcome: "ok", orgId: adaOrg, userId: ada.userId, ms: expect.any(Number) });
    expect(db).toMatchObject({ ok: true, orgId: adaOrg, requestId: call?.requestId, statements: expect.any(Number), ms: expect.any(Number) });
    expect(Number(db?.statements)).toBeGreaterThan(0);
  });

  it("gives every line a requestId, so a whole call can be found with one search", async () => {
    await (await connectAs(ada)).callTool({ name: "get_company_settings", arguments: {} });
    for (const l of lines.filter((x) => x.event === "tool_call" || x.event === "span")) expect(typeof l.requestId, JSON.stringify(l)).toBe("string");
  });

  it("records a database failure as a failed span with its kind and no message", async () => {
    setFailNext(true);
    const result = await (await connectAs(ada)).callTool({ name: "list_products", arguments: {} });
    expect(result.isError).toBe(true);
    const db = lines.find((l) => l.event === "span" && l.name === "db.transaction");
    expect(db?.ok).toBe(false);
    expect(typeof db?.errorType).toBe("string");
    expect(lines.find((l) => l.event === "tool_call")?.outcome).toBe("error");
  });

  it("never logs arguments, results, SQL or personal data", async () => {
    const client = await connectAs(ada);
    await client.callTool({ name: "invite_member", arguments: { email: "private.person@example.com" } });
    await client.callTool({ name: "list_products", arguments: { q: "a very particular secret phrase" } });
    await client.callTool({ name: "list_products", arguments: {} });
    const text = JSON.stringify(lines);
    for (const forbidden of ["private.person@example.com", "secret phrase", "SELECT", "INSERT", "set_config", ada.token]) expect(text, forbidden).not.toContain(forbidden);
  });
});

describe("spans for queues and workflows", () => {
  it("times a queue send and a workflow start, and records the failure kind without the message", async () => {
    const out: Record<string, unknown>[] = [];
    const log = (l: Record<string, unknown>) => void out.push(l);
    const ctx = { requestId: "r1", orgId: "o1" };
    await span("queue.send", ctx, async () => 1, () => ({ queue: "q" }), log);
    await expect(span("workflow.create", ctx, async () => Promise.reject(new TypeError("secret detail")), () => ({}), log)).rejects.toThrow("secret detail");
    expect(out[0]).toMatchObject({ event: "span", name: "queue.send", ok: true, queue: "q", requestId: "r1", orgId: "o1" });
    expect(out[1]).toMatchObject({ name: "workflow.create", ok: false, errorType: "TypeError" });
    expect(JSON.stringify(out)).not.toContain("secret detail");
  });

  it("counts a connection's statements, and logs one span when it closes", async () => {
    const out: Record<string, unknown>[] = [];
    const conn = tracedConnect(async () => ({ query: async () => ({ rows: [] }), end: async () => {} }), { requestId: "r2", orgId: "o2" }, (l) => void out.push(l));
    const c = await conn();
    await c.query("SELECT 1");
    await c.query("SELECT 2");
    await c.end();
    expect(out).toEqual([expect.objectContaining({ name: "db.transaction", statements: 2, ok: true, requestId: "r2" })]);
    expect(JSON.stringify(out)).not.toContain("SELECT");
  });
});

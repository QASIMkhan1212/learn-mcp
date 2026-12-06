// show_dashboard through the whole Worker: which panels come back, from which company's data, and what stays out.
// The SQL of the panels is tested on Postgres in dashboard.test.ts.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { periodRange } from "../../src/dashboard";
import { UNTRUSTED_NOTICE } from "../../src/guard";
import { tenantObjectName } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import { callConfirmed, connectAs, signUpAndConnect, type Person } from "../../test/workers/helpers";
import { calls, dashboardStub, importStub, savedSettings, setFailNext, wire } from "../../test/workers/stub-sql";

void exports;
let ada: Person;
let bob: Person;
let adaOrg: string;
let bobOrg: string;
const orgOf = async (p: Person) => String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(p.userId).first<{ id: string }>())?.id);

beforeAll(async () => {
  ada = await signUpAndConnect("ada-dash@example.com", "Ada Dash");
  bob = await signUpAndConnect("bob-dash@example.com", "Bob Dash");
  adaOrg = await orgOf(ada);
  bobOrg = await orgOf(bob);
}, 60_000);

beforeEach(async () => {
  calls.length = 0;
  wire.length = 0;
  setFailNext(false);
  importStub.row = null;
  dashboardStub.months = [{ month: "2026-01", revenue: 90, orders: 2 }];
  dashboardStub.reports = [];
  savedSettings.clear();
  for (const [org, p] of [[adaOrg, ada], [bobOrg, bob]] as const) await runInDurableObject(userStateFor(env.USER_STATE, tenantObjectName({ orgId: org, userId: p.userId })), async (_i, state) => void (await state.storage.deleteAll()));
});
afterEach(() => vi.useRealTimers());

type Dash = { period: { key: string; from: string; to: string; partial: boolean }; currency: string; panels: { type: string; [k: string]: unknown }[] };
const dash = async (p: Person, args: Record<string, unknown>) => {
  const result = await (await connectAs(p)).callTool({ name: "show_dashboard", arguments: args });
  return { result, data: result.structuredContent as Dash, text: JSON.stringify(result.content) };
};

describe("show_dashboard", () => {
  it("shows the default panels (kpis, trend, top products) for the period, with the text fallback", async () => {
    const { result, data, text } = await dash(ada, { period: "last_month" });
    expect(result.isError).toBeFalsy();
    expect(data.panels.map((p) => p.type)).toEqual(["kpis", "revenue_trend", "top_products"]);
    expect(data.currency).toBe("USD");
    expect(data.period.key).toBe("last_month");
    expect(text).toContain("Revenue: 500.00 USD");
    expect(text).toContain("Top products: Rice");
    const kpis = data.panels[0] as unknown as { items: { key: string; value: number; change_pct: number | null }[] };
    expect(kpis.items.map((k) => k.key)).toEqual(["revenue", "orders", "average_order", "customers"]);
    expect(kpis.items[0]).toMatchObject({ value: 500, change_pct: 0 }); // the stub returns the same totals for both periods
  });

  it("returns exactly the panels asked for, once each, in the order asked", async () => {
    const { data } = await dash(ada, { period: "last_quarter", panels: ["top_customers", "kpis", "top_customers"] });
    expect(data.panels.map((p) => p.type)).toEqual(["top_customers", "kpis"]);
  });

  it("runs every database panel in ONE read-only transaction for the token's company, and puts no company in any query", async () => {
    await dash(ada, { period: "last_quarter", panels: ["kpis", "revenue_trend", "forecast", "top_customers", "imports", "reports"] });
    expect(wire.filter((w) => w.text === "BEGIN READ ONLY")).toHaveLength(1);
    expect(wire.find((w) => w.text.includes("set_config"))?.params).toEqual([adaOrg]);
    expect(wire.some((w) => /INSERT|UPDATE|DELETE/.test(w.text))).toBe(false);
    for (const c of calls) {
      expect(c.org).toBe(adaOrg);
      expect(c.text).not.toContain(adaOrg);
      expect(JSON.stringify(c.params)).not.toContain(adaOrg);
    }
  });

  it("only runs the queries of the panels asked for", async () => {
    await dash(ada, { period: "last_month", panels: ["draft_order"] });
    expect(calls.some((c) => c.text.includes("FROM orders o"))).toBe(false);
  });

  it("has the forecast panel say when there is too little history, and draw it when there is enough", async () => {
    const few = (await dash(ada, { period: "last_month", panels: ["forecast"] })).data.panels[0] as unknown as { status: string; note: string };
    expect(few.status).toBe("not_enough_history");
    expect(few.note).toContain("at least 4");
    dashboardStub.months = ["01", "02", "03", "04", "05", "06"].map((m, i) => ({ month: `2026-${m}`, revenue: 100 * (i + 1), orders: i + 1 }));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-15T10:00:00Z"));
    const ok = (await dash(ada, { period: "last_month", panels: ["forecast"] })).data.panels[0] as unknown as { status: string; points: { label: string; value: number; kind: string }[]; method: string };
    expect(ok.status).toBe("ok");
    expect(ok.points.filter((p) => p.kind === "forecast").map((p) => `${p.label}:${p.value}`)).toEqual(["2026-07:700", "2026-08:800", "2026-09:900"]);
    expect(ok.method).toContain("not modelled");
  });

  it("uses the company's fiscal year start for quarters, and marks a running period as partial", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T10:00:00Z"));
    savedSettings.set(adaOrg, { currency: "EUR", fiscal_year_start_month: 4, sales_threshold: 0 });
    const fiscal = await dash(ada, { period: "this_quarter", panels: ["kpis"] });
    expect(fiscal.data.currency).toBe("EUR");
    expect(fiscal.data.period).toMatchObject({ from: "2026-10-01", to: "2026-12-31", partial: true });
    expect(fiscal.data.period).toMatchObject({ from: periodRange("this_quarter", "2026-12-06", 4).from });
    savedSettings.set(adaOrg, { currency: "EUR", fiscal_year_start_month: 11, sales_threshold: 0 });
    expect((await dash(ada, { period: "this_quarter", panels: ["kpis"] })).data.period).toMatchObject({ from: "2026-11-01", to: "2027-01-31" });
    expect((await dash(ada, { period: "last_month", panels: ["kpis"] })).data.period.partial).toBe(false);
  });

  it("shows the draft order of the person who asks, never another person's", async () => {
    await callConfirmed(await connectAs(ada), "add_to_draft", { customer_id: 1, items: [{ product_id: 1, quantity: 3 }] });
    const mine = (await dash(ada, { period: "last_month", panels: ["draft_order"] })).data.panels[0] as unknown as { draft: { lines: { quantity: number }[] } | null };
    expect(mine.draft?.lines[0]?.quantity).toBe(3);
    const bobs = (await dash(bob, { period: "last_month", panels: ["draft_order"] })).data.panels[0] as unknown as { draft: unknown };
    expect(bobs.draft).toBeNull();
  });

  it("shows the person's own imports and the reports they may see", async () => {
    importStub.row = { import_id: "11111111-1111-4111-8111-111111111111", status: "running", started_by: ada.userId, total_rows: 100, rows_done: 40, rows_failed: 5, note: null, started_at: "2026-12-05" };
    dashboardStub.reports = [{ report_id: "22222222-2222-4222-8222-222222222222", year: 2026, status: "completed", stage: null, created_at: "2026-12-04 10:00:00" }];
    const { data } = await dash(ada, { period: "last_month", panels: ["imports", "reports"] });
    expect(data.panels[0]).toMatchObject({ type: "imports", items: [{ status: "running", rows_done: 40, rows_failed: 5, total_rows: 100 }] });
    expect(data.panels[1]).toMatchObject({ type: "reports", items: [{ year: 2026, status: "completed" }] });
    const other = (await dash(bob, { period: "last_month", panels: ["imports"] })).data.panels[0] as unknown as { items: unknown[] };
    expect(other.items).toEqual([]); // another person's import is not listed
  });

  it("refuses too many panels, an unknown panel, an unknown period and an empty list, naming nothing about companies", async () => {
    const client = await connectAs(ada);
    const bad: Record<string, unknown>[] = [
      { period: "last_month", panels: ["kpis", "revenue_trend", "forecast", "top_products", "top_customers", "imports", "reports"] }, // 7 > 6
      { period: "last_month", panels: ["sql"] },
      { period: "yesterday" },
      { period: "last_month", panels: [] },
    ];
    for (const args of bad) {
      const result = await client.callTool({ name: "show_dashboard", arguments: args }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(JSON.stringify(result)).not.toContain(adaOrg);
    }
  });

  it("ignores a company or user id passed as an argument: the company comes only from the token", async () => {
    await dash(ada, { period: "last_month", panels: ["kpis"], org_id: bobOrg, user_id: bob.userId });
    for (const c of calls) expect(c.org).toBe(adaOrg);
    expect(JSON.stringify(wire.map((w) => w.params))).not.toContain(bobOrg);
  });

  it("marks the result as data (it carries customer and product names) and is read-only", async () => {
    const { result } = await dash(ada, { period: "last_month" });
    expect((result.content as { text: string }[]).at(-1)?.text).toBe(UNTRUSTED_NOTICE);
    const tool = (await (await connectAs(ada)).listTools()).tools.find((t) => t.name === "show_dashboard");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  });

  it("fails with a plain message, not a database error, when the database is down", async () => {
    setFailNext(true);
    const { result, text } = await dash(ada, { period: "last_month" });
    expect(result.isError).toBe(true);
    expect(text).not.toMatch(/postgres|password|ECONN/i);
  });

  it("gives a member the same dashboard (it is a read), scoped to their own company", async () => {
    const { data } = await dash(bob, { period: "last_month", panels: ["kpis"] });
    expect(data.panels).toHaveLength(1);
    for (const c of calls) expect(c.org).toBe(bobOrg);
  });
});

// The eval set must stay true to the server: every expected tool exists, every expected argument is one the tool takes,
// and every expected widget is the one the tool really opens. Offline; the real-model run is `npm run evals`.
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGET_OF_TOOL, checkCase, isSubset, renderTable, type EvalCase } from "../../scripts/eval-tools-lib";
import evalFile from "../../evals/tools.json";
import { connectAs, signUpAndConnect, type Person } from "../../test/workers/helpers";

void exports;
let tools: { name: string; inputSchema: { properties?: Record<string, { enum?: unknown[] }> }; _meta?: { ui?: { resourceUri?: string } } }[];
const cases = evalFile.cases as EvalCase[];

beforeAll(async () => {
  const person: Person = await signUpAndConnect("eval-check@example.com", "Eval Check");
  tools = (await (await connectAs(person)).listTools()).tools as typeof tools;
}, 60_000);

const tool = (name: string) => tools.find((t) => t.name === name);
const names = (c: EvalCase) => (c.expect.tool ? [c.expect.tool] : (c.expect.anyOf ?? []));

describe("the eval set", () => {
  it("has 30 cases with unique ids, a prompt and an expectation", () => {
    expect(cases).toHaveLength(30);
    expect(new Set(cases.map((c) => c.id)).size).toBe(30);
    for (const c of cases) {
      expect(c.prompt.length, c.id).toBeGreaterThan(10);
      expect(names(c).length, c.id).toBeGreaterThan(0);
    }
  });

  it("expects only tools the server has, with arguments those tools take (enum values included)", () => {
    for (const c of cases) {
      for (const name of names(c)) expect(tool(name), `${c.id}: ${name}`).toBeDefined();
      if (!c.expect.args) continue;
      const only = tool(names(c)[0]!)!;
      for (const [key, value] of Object.entries(c.expect.args)) {
        const prop = only.inputSchema.properties?.[key];
        expect(prop, `${c.id}: ${key}`).toBeDefined();
        if (prop?.enum) expect(prop.enum, `${c.id}: ${key}`).toContain(value);
      }
    }
  });

  it("expects the widget a tool really opens, and covers every widget", () => {
    for (const [name, screen] of Object.entries(WIDGET_OF_TOOL)) expect(tool(name)?._meta?.ui?.resourceUri, name).toContain(`/${screen}.html`);
    const widgetTools = tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => t.name).sort();
    expect(widgetTools).toEqual(Object.keys(WIDGET_OF_TOOL).sort());
    const covered = new Set(cases.filter((c) => c.expect.widget).flatMap(names));
    for (const name of widgetTools) expect(covered.has(name), `no case opens ${name}`).toBe(true);
  });

  it("covers most of the tools, and marks the cases that change data", () => {
    const covered = new Set(cases.flatMap(names));
    expect(covered.size).toBeGreaterThanOrEqual(19); // the rest are admin or destructive tools, kept out of automated runs on purpose;
    for (const c of cases) if (names(c).some((n) => ["create_order", "start_sales_report", "bulk_import_orders", "submit_draft", "add_to_draft"].includes(n))) expect(c.writes, c.id).toBe(true);
    for (const name of ["remove_member", "approve_report", "invite_member", "clear_draft"]) expect(covered.has(name), name).toBe(false); // evals never ask for destructive tools
  });
});

describe("the checker", () => {
  const c: EvalCase = { id: "t", role: "x", prompt: "a prompt long enough", expect: { tool: "get_sales_summary", args: { group_by: "month" }, widget: "sales-chart" } };
  it("passes on the right first tool with the expected arguments, extra arguments allowed", () => {
    expect(checkCase(c, [{ name: "get_sales_summary", input: { group_by: "month", limit: 12 } }]).pass).toBe(true);
  });
  it("fails on the wrong tool, wrong arguments, no tool, or a wrong widget; only the FIRST call counts", () => {
    expect(checkCase(c, [{ name: "list_orders", input: {} }]).reason).toContain("called list_orders");
    expect(checkCase(c, [{ name: "get_sales_summary", input: { group_by: "product" } }]).reason).toContain("do not include");
    expect(checkCase(c, []).reason).toContain("no tool");
    expect(checkCase(c, [{ name: "list_orders", input: {} }, { name: "get_sales_summary", input: { group_by: "month" } }]).pass).toBe(false);
    expect(checkCase({ ...c, expect: { tool: "get_order", widget: "sales-chart" } }, [{ name: "get_order", input: {} }]).reason).toContain("does not open");
  });
  it("accepts any listed tool for anyOf, and compares arguments by value", () => {
    const any: EvalCase = { ...c, expect: { anyOf: ["a", "b"] } };
    expect(checkCase(any, [{ name: "b", input: {} }]).pass).toBe(true);
    expect(isSubset({ n: 5 }, { n: 5, x: 1 })).toBe(true);
    expect(isSubset({ n: 5 }, { n: "5" })).toBe(false);
  });
  it("renders a results table with the score", () => {
    const table = renderTable([checkCase(c, []), checkCase(c, [{ name: "get_sales_summary", input: { group_by: "month" } }])], { client: "x", model: "m", date: "2026-12-06" });
    expect(table).toContain("**1/2 passed**");
    expect(table).toContain("| t | FAIL |");
  });
});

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
const allCases = cases;

beforeAll(async () => {
  const person: Person = await signUpAndConnect("eval-check@example.com", "Eval Check");
  tools = (await (await connectAs(person)).listTools()).tools as typeof tools;
}, 60_000);

const tool = (name: string) => tools.find((t) => t.name === name);
const names = (c: EvalCase) => (c.expect.tool ? [c.expect.tool] : (c.expect.anyOf ?? []));

describe("the eval set", () => {
  it("has 25 cases with unique ids, a prompt and an expectation, from both a worker and a manager", () => {
    expect(cases).toHaveLength(25);
    expect(new Set(cases.map((c) => c.id)).size).toBe(25);
    for (const c of cases) {
      expect(c.prompt.length, c.id).toBeGreaterThan(10);
      expect(names(c).length, c.id).toBeGreaterThan(0);
    }
  });

  it("asks as both a stockroom worker and a manager", () => {
    expect(new Set(cases.map((c) => c.role))).toEqual(new Set(["stockroom worker", "manager"]));
    expect(cases.filter((c) => c.role === "manager").length).toBeGreaterThanOrEqual(5);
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
    const covered = new Set(allCases.filter((c) => c.expect.widget).flatMap(names));
    for (const name of widgetTools) expect(covered.has(name), `no case opens ${name}`).toBe(true);
  });

  it("covers most of the tools, and marks the cases that change data", () => {
    const covered = new Set(cases.flatMap(names));
    expect(covered.size).toBeGreaterThanOrEqual(15); // the rest are admin or destructive tools, kept out of automated runs on purpose
    const WRITERS = ["record_stock_movement", "receive_purchase_order", "add_to_po_draft", "clear_po_draft", "add_supplier", "add_product", "create_purchase_order", "submit_po_draft"];
    for (const c of cases) if (names(c).some((n) => WRITERS.includes(n))) expect(c.writes, c.id).toBe(true);
    for (const name of ["remove_member", "approve_purchase_order", "cancel_purchase_order", "update_company_settings", "invite_member"]) expect(covered.has(name), name).toBe(false); // evals never ask for destructive tools
  });
});

describe("the checker", () => {
  const c: EvalCase = { id: "t", role: "x", prompt: "a prompt long enough", expect: { tool: "get_purchase_order", args: { po_id: 7 }, widget: "po-card" } };
  it("passes on the right first tool with the expected arguments, extra arguments allowed", () => {
    expect(checkCase(c, [{ name: "get_purchase_order", input: { po_id: 7, limit: 12 } }]).pass).toBe(true);
  });
  it("fails on the wrong tool, wrong arguments, no tool, or a wrong widget; only the FIRST call counts", () => {
    expect(checkCase(c, [{ name: "list_products", input: {} }]).reason).toContain("called list_products");
    expect(checkCase(c, [{ name: "get_purchase_order", input: { po_id: 9 } }]).reason).toContain("do not include");
    expect(checkCase(c, []).reason).toContain("no tool");
    expect(checkCase(c, [{ name: "list_products", input: {} }, { name: "get_purchase_order", input: { po_id: 7 } }]).pass).toBe(false);
    expect(checkCase({ ...c, expect: { tool: "get_product", widget: "po-card" } }, [{ name: "get_product", input: {} }]).reason).toContain("does not open");
  });
  it("accepts any listed tool for anyOf, and compares arguments by value", () => {
    const any: EvalCase = { ...c, expect: { anyOf: ["a", "b"] } };
    expect(checkCase(any, [{ name: "b", input: {} }]).pass).toBe(true);
    expect(isSubset({ n: 5 }, { n: 5, x: 1 })).toBe(true);
    expect(isSubset({ n: 5 }, { n: "5" })).toBe(false);
  });
  it("renders a results table with the score", () => {
    const table = renderTable([checkCase(c, []), checkCase(c, [{ name: "get_purchase_order", input: { po_id: 7 } }])], { client: "x", model: "m", date: "2026-12-06" });
    expect(table).toContain("**1/2 passed**");
    expect(table).toContain("| t | FAIL |");
  });
});

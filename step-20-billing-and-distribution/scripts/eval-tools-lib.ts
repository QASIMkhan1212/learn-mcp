// The tool-choice eval (step 17): the cases, the check, the results table. No network here, so it is unit-tested.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Expect {
  tool?: string;
  anyOf?: string[];
  args?: Record<string, unknown>;
  widget?: string;
  /** Panels the dashboard call must include (it may add others). */
  panels?: string[];
}
export interface EvalCase {
  id: string;
  role: string;
  prompt: string;
  expect: Expect;
  writes?: boolean;
}
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}
export interface CaseResult {
  id: string;
  prompt: string;
  pass: boolean;
  expected: string;
  got: string;
  reason: string;
}

/** The screen each tool opens: its own UI resource. A test compares this with the server's real tool metadata. */
export const WIDGET_OF_TOOL: Record<string, string> = {
  get_my_plan: "plan-usage",
  list_orders: "orders-table",
  get_sales_summary: "sales-chart",
  show_dashboard: "dashboard",
  show_order_form: "order-form",
  show_report_task: "task-status",
};

export const EVAL_SETS = ["tools", "dashboard"] as const;
export type EvalSet = (typeof EVAL_SETS)[number];

export function loadCases(path = join(import.meta.dirname, "..", "evals", "tools.json")): EvalCase[] {
  return (JSON.parse(readFileSync(path, "utf8")) as { cases: EvalCase[] }).cases;
}

const acceptable = (e: Expect): string[] => (e.tool ? [e.tool] : (e.anyOf ?? []));

/** Is every key of `want` present in `got` with the same value? (Extra arguments the model adds are fine.) */
export function isSubset(want: Record<string, unknown>, got: Record<string, unknown>): boolean {
  return Object.entries(want).every(([k, v]) => JSON.stringify(got[k]) === JSON.stringify(v));
}

/** Judges one case from the tools the model called, in order. Only the FIRST call counts: it is the model's choice. */
export function checkCase(c: EvalCase, calls: ToolCall[]): CaseResult {
  const expected = acceptable(c.expect).join(" | ");
  const first = calls[0];
  const base = { id: c.id, prompt: c.prompt, expected, got: first?.name ?? "(no tool)" };
  if (!first) return { ...base, pass: false, reason: "the model called no tool" };
  if (!acceptable(c.expect).includes(first.name)) return { ...base, pass: false, reason: `called ${first.name}` };
  if (c.expect.args && !isSubset(c.expect.args, first.input)) return { ...base, pass: false, reason: `arguments ${JSON.stringify(first.input)} do not include ${JSON.stringify(c.expect.args)}` };
  if (c.expect.panels) {
    const chosen = Array.isArray(first.input.panels) ? (first.input.panels as unknown[]) : [];
    const missing = c.expect.panels.filter((p) => !chosen.includes(p));
    if (missing.length) return { ...base, pass: false, reason: `panels ${JSON.stringify(chosen)} are missing ${missing.join(", ")}` };
  }
  if (c.expect.widget && WIDGET_OF_TOOL[first.name] !== c.expect.widget) return { ...base, pass: false, reason: `${first.name} does not open ${c.expect.widget}` };
  return { ...base, pass: true, reason: "" };
}

export function renderTable(results: CaseResult[], meta: { client: string; model: string; date: string }): string {
  const passed = results.filter((r) => r.pass).length;
  const lines = [`# Automated tool-choice eval`, "", `Client: ${meta.client} · model: ${meta.model} · ${meta.date} · **${passed}/${results.length} passed**`, "", "| id | result | expected | got | note |", "| --- | --- | --- | --- | --- |"];
  for (const r of results) lines.push(`| ${r.id} | ${r.pass ? "PASS" : "FAIL"} | ${r.expected} | ${r.got} | ${r.reason.replaceAll("|", "\\|")} |`);
  return `${lines.join("\n")}\n`;
}

export function passRate(results: CaseResult[]): number {
  return results.length === 0 ? 0 : results.filter((r) => r.pass).length / results.length;
}

/** The release gate: an empty run never passes, and neither does a rate below the baseline. */
export function gate(results: CaseResult[], minPassRate: number): { ok: boolean; message: string } {
  const rate = passRate(results);
  const text = `${results.filter((r) => r.pass).length}/${results.length} passed (${Math.round(rate * 100)}%), baseline ${Math.round(minPassRate * 100)}%`;
  return results.length > 0 && rate >= minPassRate ? { ok: true, message: `Eval gate passed: ${text}` } : { ok: false, message: `Eval gate FAILED: ${text}` };
}

export function loadBaseline(set: EvalSet = "tools", path = join(import.meta.dirname, "..", "evals", "tools-baseline.json")): number {
  const file = JSON.parse(readFileSync(path, "utf8")) as { minPassRate: number; dashboardMinPassRate: number };
  const value = set === "dashboard" ? file.dashboardMinPassRate : file.minPassRate;
  if (typeof value !== "number" || value < 0 || value > 1) throw new Error(`evals/tools-baseline.json: the ${set} pass rate must be a number from 0 to 1`);
  return value;
}

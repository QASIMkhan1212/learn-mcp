// Usage: npm run evals [-- --set tools] [--include-writes]
// Exit code 1 when the pass rate is below evals/tools-baseline.json: this is the gate in front of a production release.
// Sends each prompt in evals/tools.json to the Claude API with YOUR staging server attached through the MCP connector,
// and checks which tool the model called first. Costs a little per run. Run it against a STAGING company, never a real client's.
// Needs in .dev.vars: ANTHROPIC_API_KEY, EVAL_MCP_URL (https://learn-mcp-step-17.<you>.workers.dev/mcp), EVAL_MCP_TOKEN
// (a bearer access token for a test admin on the staging company; see OBSERVABILITY.md "Getting a token for evals"), optional EVAL_MODEL.
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { checkCase, EVAL_SETS, gate, loadBaseline, loadCases, renderTable, type EvalSet, type CaseResult, type ToolCall } from "./eval-tools-lib.ts";

const { ANTHROPIC_API_KEY: key, EVAL_MCP_URL: url, EVAL_MCP_TOKEN: token, EVAL_MODEL: model = "claude-sonnet-5-5" } = process.env;
if (!key || !url || !token) {
  console.error("Set ANTHROPIC_API_KEY, EVAL_MCP_URL and EVAL_MCP_TOKEN in .dev.vars (see .dev.vars.example).");
  process.exit(1);
}
const includeWrites = process.argv.includes("--include-writes");
const setArg = process.argv.includes("--set") ? process.argv[process.argv.indexOf("--set") + 1] : "tools";
if (!(EVAL_SETS as readonly string[]).includes(setArg ?? "")) {
  console.error(`--set must be one of: ${EVAL_SETS.join(", ")}`);
  process.exit(1);
}
const set = setArg as EvalSet;
const cases = loadCases(join(import.meta.dirname, "..", "evals", `${set}.json`)).filter((c) => includeWrites || !c.writes);

async function ask(prompt: string): Promise<ToolCall[]> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key!, "anthropic-version": "2023-06-01", "anthropic-beta": "mcp-client-2025-11-20" },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        system: "You are the assistant for the stockroom of a small distributor, using Stockroom Inventory. Use the connected tools to answer. Today's date is " + new Date().toISOString().slice(0, 10) + ".",
        messages: [{ role: "user", content: prompt }],
        mcp_servers: [{ type: "url", url, name: "stockroom", authorization_token: token }],
        tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
      }),
    });
    if (response.status === 429 || response.status >= 500) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    if (!response.ok) throw new Error(`Claude API ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const body = (await response.json()) as { content: { type: string; name?: string; input?: Record<string, unknown> }[] };
    return body.content.filter((b) => b.type === "mcp_tool_use").map((b) => ({ name: b.name ?? "", input: b.input ?? {} }));
  }
  throw new Error("Claude API kept failing");
}

const results: CaseResult[] = [];
for (const c of cases) {
  try {
    results.push(checkCase(c, await ask(c.prompt)));
  } catch (error) {
    results.push({ id: c.id, prompt: c.prompt, pass: false, expected: "", got: "(error)", reason: error instanceof Error ? error.message : "failed" });
  }
  const r = results.at(-1)!;
  console.log(`${r.pass ? "PASS" : "FAIL"} ${r.id} ${r.reason}`);
}
const date = new Date().toISOString().slice(0, 10);
const outDir = join(import.meta.dirname, "..", "evals", "results") + "/";
mkdirSync(outDir, { recursive: true });
const table = renderTable(results, { client: "Claude API (MCP connector)", model, date });
writeFileSync(`${outDir}automated-${set}-${date}.md`, table);
console.log(table);
// The release gate: below the baseline in evals/tools-baseline.json the run fails (CI blocks the production release).
// Individual misses are reported but do not fail it: model choices vary a little between runs.
const verdict = gate(results, loadBaseline(set));
console.log(verdict.message);
if (!verdict.ok) process.exitCode = 1;

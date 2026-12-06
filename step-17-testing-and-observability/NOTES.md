Live /mcp URL: https://learn-mcp-step-17.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 17 notes: Testing, evals and observability

## What changed
- `src/telemetry.ts`: `span()` and `tracedConnect()`. Every database transaction, queue send and workflow start logs one `span` line (name, `requestId`, company, ok, error kind, ms, statement count; never SQL or data). `tool_call` audit lines gained `errorType`.
- `wrangler.jsonc`: Workers Logs and traces on, full sampling.
- `evals/tools.json` (30 prompts), `scripts/eval-tools.ts` (`npm run evals`: Claude API + MCP connector), `scripts/eval-tools-lib.ts` (checker and results table), `evals/manual-results.md` (the manual pass, to fill in).
- Tests: `tests/evals` (the eval set matches the server), `tests/observability` (log and span content, no secrets or personal data). 426 tests in all.
- `.github/workflows/step-17-tests.yml` at the repo root: typecheck, the full suite, and the cross-tenant suite as its own step.
- `OBSERVABILITY.md`: where to look when something breaks.
- No new migration. The Neon branch `step-17` is created from `step-16`.

## Setup
1. Create the Neon branch `step-17` from `step-16`; use its connection string in `.dev.vars`, as the Worker secret and in Hyperdrive. Set `REQUEST_STATE_SECRET` and the other secrets for this new Worker (`wrangler secret put ...`).
2. `npm install`, `npm test`, `npm run deploy`.
3. For the automated eval: add `ANTHROPIC_API_KEY`, `EVAL_MCP_URL` and `EVAL_MCP_TOKEN` to `.dev.vars` (staging company only), then `npm run evals`. Commit the file it writes in `evals/results/`.
4. Fill in `evals/manual-results.md` in claude.ai, Claude Desktop and ChatGPT.
5. Push; check the Actions tab is green. Screenshots (`claude.png`, `chatgpt.png`): passing CI, your eval results, and a trace of a tool call.

## Limits
Evals check the first tool chosen, not answer quality. Custom spans are log lines sharing a `requestId`, not nodes in Cloudflare's trace tree. No automated eval result is included: it needs your API key and deployed server.

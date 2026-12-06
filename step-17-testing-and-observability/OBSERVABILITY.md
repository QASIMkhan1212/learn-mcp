# Where to look when something breaks

Everything the server logs is one JSON object per line, found in **Workers & Pages → learn-mcp-step-17 → Observability → Logs**. Traces are in the same place under **Traces**. Both are switched on in `wrangler.jsonc` (`observability`).

## The three kinds of line

| `event` | One per | Fields | Answers |
| --- | --- | --- | --- |
| `tool_call` | tool call | `requestId`, `orgId`, `userId`, `tool`, `outcome`, `errorType` (on an exception), `ms` | Who called what, and how did it end? |
| `span` | database transaction, queue send, workflow start | `name` (`db.transaction`, `queue.send`, `queue.send_batch`, `workflow.create`), `requestId`, `orgId`, `ok`, `errorType`, `ms`, plus `statements` or the queue/workflow name | Where did the time go, and which dependency failed? |
| named events (`db_error`, `import_batch_error`, `event_delivery_error`, `rate_limited`, `order_created`, ...) | thing that happened | `requestId`, `orgId`, a kind, never a message | What happened inside a handler or a background consumer? |

`outcome` is `ok`, `error`, `exception`, `confirmation_requested`, `confirmation_refused` or `rate_limited`.

**Never in a log line:** tool arguments or results, SQL text or parameters, emails, tokens, secrets, error messages (a database message can quote a row). Tests in `tests/observability` and `tests/security` check this.

## Following one call

1. Find the `tool_call` line (filter `event = tool_call`, and `tool`, `orgId` or `userId` if you know them).
2. Copy its `requestId` and search for it: you get the `span` lines and any named event from that call, in order.
3. In **Traces**, open the request with the same time; Cloudflare's automatic spans show the subrequests (Neon through Hyperdrive, Workers AI, Durable Objects) under it.

Background work (queue consumers, the Workflow) keeps the `requestId` of the request that started it, so a bulk import or a report can be followed from the tool call to its last batch.

## "It broke" playbook

| Symptom | Look for | Likely cause and next step |
| --- | --- | --- |
| A tool says the database could not answer | `span db.transaction` with `ok: false` and `errorType`; a `db_error` line with a SQLSTATE `code` | Neon asleep or the connector password rotated: check Hyperdrive and `docs/costs-and-cleanup.md`; retry |
| Slow tool | `ms` on `tool_call` vs `ms` of its spans | Large `db.transaction` `ms` with many `statements`: a query loop. Large `ms` with few: an index or Neon cold start |
| Everyone gets 401 | No `tool_call` lines at all; Observability → Logs → status 401 | `BETTER_AUTH_SECRET` changed or token audience wrong; sign in again |
| Someone says "I'm not allowed" | `tool_call` with `outcome: error` for that `userId` and an admin tool | Their role is `member`; step 4's members tool |
| Searches refused | `outcome: rate_limited` | The 30 per minute read limit (`READ_LIMIT_PER_MINUTE`) |
| Import or report stuck | `import_batch_error`, `workflow.create` span failures, the dead-letter queue (`stockroom-events-dlq`) | Message in the dead-letter queue: read its `requestId`, then the logs for that id |
| Webhook not delivered | `event_delivery_error` with a category (`timeout`, `http_5xx`) | The receiver is down; deliveries retry |

## Metrics

**Observability → Metrics** shows requests, errors, CPU time and duration per Worker; **Queues** shows backlog and dead letters; **Hyperdrive** shows connections and cache (off by design). For tool-level numbers, use the Logs query builder: count `tool_call` grouped by `tool` and `outcome`, and a p95 of `ms` by `tool`.

## Tests, evals and CI

- **Unit and integration tests** (`npm test`): run inside the Workers runtime with real KV, D1, Durable Object and Queue bindings, a stub for Postgres and PGlite for row-level security. Calls go over MCP as signed-in test users.
- **Cross-tenant suite:** `test/sql`, `tests/tenancy`, `tests/security`. It runs on every push in `.github/workflows/step-17-tests.yml` as its own named step.
- **Evals** (`npm run evals`): 30 prompts in `evals/tools.json`. `tests/evals` keeps the set true to the server offline (tools exist, arguments valid, widgets match). The real run sends each prompt to the Claude API with your staging server attached through the MCP connector and writes `evals/results/automated-<date>.md`. It skips cases that change data unless you add `--include-writes`. Destructive tools are never asked for.
- **Manual pass:** `evals/manual-results.md`: the same prompts in claude.ai, Claude Desktop and ChatGPT.

### Getting a token for evals

Use a test admin on a **staging company** (never a client's). Connect the deployed server once in Claude so the account exists, then request an access token for that user from your own `/api/auth` OAuth endpoints (the same flow `test/workers/helpers.ts` follows) and put it in `EVAL_MCP_TOKEN`. Tokens are short-lived: get a new one per run.

## Honest limits

- Spans are log lines with a shared `requestId`, plus Cloudflare's automatic traces. Cloudflare's custom-span API is not used, so a custom span does not appear as a node inside the trace tree.
- Logs are kept for a limited time by Cloudflare; export them (Logpush) if a client needs longer.
- The eval measures which tool the model picks first, not the quality of its final answer, and results vary a little between runs: rerun a failing case before changing a description.

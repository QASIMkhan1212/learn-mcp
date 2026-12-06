Live /mcp URL: https://learn-mcp-step-16.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 16 notes: Security hardening

## What changed
- `SECURITY.md`: threat model, 14 risks each with its fix and test, secret rotation, honest limits.
- `src/permissions.ts`: one table (`TOOL_PERMISSION`) of what every tool needs (read, write, admin). A tool missing from it cannot be registered. Optional `stockroom:*` token scopes can narrow a role, never widen it (`403 insufficient_scope`).
- `src/confirm.ts` + `src/guard.ts`: every tool is wrapped once. The guard checks permission, asks for confirmation on destructive tools (remove member, approve report, bulk import, replace policy), limits costly searches, marks results that carry people's text as untrusted data, and writes an audit line (no arguments, no results).
- Confirmations: `input_required` form for clients that show forms; a two-call token for the rest. State is sealed with `REQUEST_STATE_SECRET` and bound to company, user, tool, arguments, expiry and a single-use nonce.
- Every id argument is bounded; a test audits the published schema of every tool.
- Search tools: 30 per person per minute (`READ_LIMIT_PER_MINUTE`).

## Setup
1. `openssl rand -base64 32`, then `npx wrangler secret put REQUEST_STATE_SECRET`. Put the same value in `.dev.vars` for local runs. The server refuses to start without it (32+ bytes).
2. No new migration. Neon branch `step-16` is created from `step-15`; use its connection string for `.dev.vars`, the Worker secret and Hyperdrive.
3. `npm install`, `npm test`, `npm run deploy`.

## Try it in Claude and ChatGPT
Follow "Manual check after deploy" in `SECURITY.md`. Save screenshots as `claude.png` and `chatgpt.png` in this folder.

## Limits
Audit log is console JSON (Workers Logs), not a tamper-proof table. Scopes narrow roles only once the authorization server issues them. See `SECURITY.md`.

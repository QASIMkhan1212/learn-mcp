Live /mcp URL: https://learn-mcp-step-14.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 14 notes: long-running work with Tasks

## What changed
- `generate_sales_report` starts the step 13 Workflow. A client that declares the Tasks extension (`io.modelcontextprotocol/tasks`) gets a task back (`resultType: "task"`); other clients get a normal answer pointing to `get_report_status` and `approve_report`.
- Custom methods `tasks/get`, `tasks/update`, `tasks/cancel` (`src/tasks.ts`). The SDK has no Tasks runtime, so they are registered with `setRequestHandler`. The server declares the extension in `capabilities.extensions`.
- Task id = Workflow instance id = report id. Status is read from the `sales_reports` row, so any Worker copy can answer.
- New widget `show_report_task` (screen `task-status`) polls `get_report_status`.
- Migration `0012_report_tasks.sql`: statuses `needs_confirmation` and `cancelled`, column `order_count`.

## Status mapping
| Report status | Task status |
| --- | --- |
| running | working (with the stage text) |
| needs_confirmation | input_required (a form asking `confirm`) |
| pending_approval | working ("approve with approve_report") |
| published | completed (with the result) |
| cancelled | cancelled |
| refused, expired, failed | failed (fixed message) |

## Confirmation
Reports started as a task with more than `LARGE_REPORT_ORDERS` (default 5000) orders pause at `input_required`. `tasks/update` with `inputResponses["confirm-large-report"] = {action: "accept", content: {confirm: true}}` resumes; anything else cancels; no answer in 1 day expires it.

## Neon and deploy
Create Neon branch `step-14` from `step-13`, run the migrations (including 0012), set secrets as in step 13 (queues from step 12 are still needed), `npm test`, `npm run deploy`.

## Try it
Claude and ChatGPT: ask "Generate the 2026 sales report", then "How is it going?", then approve with `approve_report`. For a client with no Tasks support, use the MCP Inspector and send JSON-RPC with `_meta["io.modelcontextprotocol/clientCapabilities"].extensions` set, then `tasks/get`.

## Known limits
- Tasks is a beta extension. Wire details follow the 2026-07-28 draft; the older 2025-11-25 experimental task shape is not implemented.
- The SDK adds an empty `content: []` to the task result. Harmless.
- Approval stays a separate tool (`approve_report`); the task shows "working" meanwhile.
- Not verified here: real Cloudflare Workflows, Neon, Hyperdrive, and real Claude or ChatGPT Tasks support (still rolling out). Tests use the Workers test runtime, a stub database and PGlite.

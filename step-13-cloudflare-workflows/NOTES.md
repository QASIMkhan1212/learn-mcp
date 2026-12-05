Live /mcp URL: https://learn-mcp-step-13.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 13 notes: the sales report as a Cloudflare Workflow

## What changed
- New `SalesReportWorkflow` (`src/report-workflow.ts`), bound as `SALES_REPORT` in the same Worker that serves `/mcp`. The Workflow is named `learn-mcp-step-13-sales-report` (Workflow names are per account, so each step needs its own).
- Three tools (28 in total): `start_sales_report` (returns a report id at once), `get_report_status` (status, stage, pages read, the Workflow's own state and, when ready, the report) and `approve_report` (admins only).
- Migration `0011_sales_reports.sql` adds `sales_reports` (forced row-level security). Run it on Neon branch `step-13` (copy of `step-12`).
- SQL and totals live in `src/reports.ts`.

## The steps of one run
1. `check-starter`: is the person who started it still a member (read from D1)?
2. `read-page-1`, `read-page-2`, ...: one step per page of 500 orders (keyset paging by order id), each returning small partial totals. Finished pages are never re-read after a restart. Limit 200 pages (100,000 orders).
3. `compute-summary`: totals by month, top 10 products and customers, with names.
4. `save-report`: re-checks the starter, then saves the report as `pending_approval`.
5. `wait-for-approval`: `step.waitForEvent`, timeout 3 days. While it waits the instance uses no compute and nothing is held in memory; Workflows keeps its saved step results and wakes it when the event arrives.
6. `publish-or-refuse`: reads from the database NOW that the starter is still a member and the approver is still an admin of this company. If so it publishes; if not it marks the report `refused` with a fixed reason.
If a step keeps failing after 3 retries (5 s, 10 s, 20 s), a last step records `failed` and the run ends as errored. If nobody approves in 3 days the report becomes `expired`.

## Why each step is safe to repeat
Reads change nothing. `save-report`, `publish-or-refuse` and the close steps are UPDATEs guarded by the current status, so repeating one after it succeeded changes nothing, and a late retry cannot move a finished report backwards. The report id is the instance id, so there is one row per run.

## Deploy and try
1. Neon: branch `step-13` from `step-12`, apply migrations, update `.dev.vars` and Hyperdrive as before. The queues from step 12 are still needed (the Worker keeps the import consumer).
2. `npm install`, `npm test`, `npm run typecheck`, `npm run deploy`. Deploying creates the Workflow.
3. In Claude and ChatGPT: "Start a sales report for 2026." then "Check on it until it finishes." (it stops at `pending_approval`) then "Approve it." then "Check the status again" (`published`). Create some orders first (steps 6 to 12 tools, or the bulk import with `data/sample-orders.csv`) so there is something to report.
4. Dashboard: Workers & Pages, Workflows, `learn-mcp-step-13-sales-report`: open an instance to see each step, its result, retries and the wait.
5. See a retry: in the test suite it is `mockStepError` in `tests/reports/worker.test.ts`. On the deployed Worker, a step that fails shows its attempts in the instance view; to cause one, temporarily point the Hyperdrive binding at a wrong database in a throwaway deploy and watch `read-page-1` retry, then restore it.
6. Demotion test: as an admin start a report, wait for `pending_approval`, change your own role to member, then ask another admin to approve (or approve first and demote at once); the report ends `refused`.
7. Save `claude.png` and `chatgpt.png` here and tag `step-13-done` in GitHub Desktop.

## Known limitations
- Who may see a run: the starter and company admins. Approving requires the report to be `pending_approval` when the tool runs; an approval sent in the instant before the run reaches the wait is not possible by design.
- An approval is the first valid event the run receives; a second approval is ignored.
- A year with more than 100,000 orders is refused (the run ends `failed` with a clear note).
- `get_report_status` shows the Workflow's own state as `workflow_status` on a best-effort basis (it is empty if the Workflow cannot be reached).

## Not verified here
Cloudflare's production Workflows engine (durability across real restarts, the 3-day wait), Neon, Hyperdrive, and how Claude and ChatGPT behave. Tests used the local Workflows test runtime with a stand-in database for the Worker tests, and PGlite for the SQL.

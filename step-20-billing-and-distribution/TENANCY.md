# Stockroom tenancy decision record

Stockroom serves many companies (its customers) from one MCP server. This records how the server keeps them apart, and why.

## Isolation models compared

| Model | How it separates companies | Cost and effort | Isolation strength | When it fits |
| --- | --- | --- | --- | --- |
| **Shared tables + row-level security (RLS)** | One database, every row has `org_id`, Postgres filters rows per transaction | Cheapest, one migration, one connection pool | Strong if every table has a forced policy and the role has no BYPASSRLS; one mistake can expose all companies | Most small and mid-size customers |
| **Schema per tenant** | One database, a schema per company | Migrations run once per schema, catalog grows, pooling gets awkward | Medium: a `search_path` mistake crosses | Rarely worth it here |
| **Database per tenant** | A whole Neon database (branch or project) per company | One Hyperdrive config and one migration run per company; cost grows with companies | Strongest: no shared rows to leak, own backups, own region | Enterprise customers who demand it |

## Decision

Two tiers, chosen per company in the `tenants` registry:

- **shared** (default, no registry row): shared tables with forced RLS (step 6).
- **enterprise**: a dedicated Neon database behind its own Hyperdrive binding, **still with the same RLS policies inside it** (defence in depth: a routing bug that sent company A to company E's database would still show nothing, because A's id matches no rows there).

Tools never know the tier. They call `forTenant(router.connectFor(ctx), ctx.orgId, fn)`; the router (`src/router.ts`) decides which database.

## Where the company comes from

1. The token carries the company chosen when the person connected (`org_id` claim, step 4).
2. `resolveIdentity` re-reads membership and role from D1 on **every request**, so removal or demotion applies on the next call (tested: a removed member's connection gets 403).
3. `createRouter(env).resolve(identity)` adds the tier (KV cache `org:<orgId>:tier`, 60 s) and returns the `TenantContext` once per request.
4. No tool, resource or prompt takes a company or user id, and there is no switch-company tool. To work in another company, reconnect and choose it (`list_my_companies` explains this). A test checks every tool's input schema for forbidden field names.

## Every place the company is enforced

| Place | Rule | Where / test |
| --- | --- | --- |
| Neon rows | `org_id` on every row; RLS forced, `USING` + `WITH CHECK`; company set per transaction | migrations 0005, 0006; matrix |
| Which database | router from the verified company; allowlist of binding names; fails closed with 503 | `src/router.ts`, `tiers.ts`; worker tests |
| KV keys | `org:<orgId>:...` built only by `tenantKey`, which refuses `:` and odd characters in parts | `src/tenant.ts`; helper tests; planted-key test |
| Durable Object names (step 11) | `tenantObjectName(ctx)`: `org:<orgId>:user:<userId>` or `org:<orgId>` | `src/tenant.ts` |
| Queue messages, Workflows, tasks, events (steps 12 to 16) | carry `TenantEnvelope`; handler calls `parseEnvelope` and re-checks membership | `src/tenant.ts` |
| Logs | audit events carry `orgId`, `userId`, `requestId`; never rows or database messages | `src/server.ts` |
| Auth data (D1) | every company query binds `ctx.orgId` from the token; member and invitation changes are admin-only | company tools |
| Resources and prompts | none remain after step 5 (the notes example was replaced), so nothing to scope here | n/a |

## Company life cycle

- **Create**: signing up creates a personal company (step 4).
- **Invite**: `invite_member` (admin) records a 7-day pending invitation and returns a link. The invitee signs in with that email and accepts at `/accept-invitation` (Better Auth checks the email; another person's accept fails, tested). Nothing is emailed by the server.
- **Switch**: reconnect and choose the company; one connection speaks for one company.
- **Remove**: `remove_member` (admin); effective on the removed person's next call. An admin cannot remove themselves.
- **Close**: not built as a tool. It is an operator task (remove members, export and delete the company's rows as the owner role, delete its registry row). The procedure is untested.
- **Move to enterprise**: copy the company's rows into the dedicated database (same schema), then `npm run db:set-tier -- <orgId> enterprise HYPERDRIVE_ENTERPRISE`. The copy itself is not automated here.

## Limits to know

- Each dedicated database needs its own Hyperdrive binding in `wrangler.jsonc` and a name in `src/tiers.ts`, so this scales to a handful of enterprise customers, not hundreds.
- A tier change, or a settings change made elsewhere, can take up to 60 seconds to show (KV cache).
- Single sign-on (`@better-auth/sso`) is not built in this step (it was optional).

## Test results

- `tests/tenancy/` (45 tests): router and fail-closed behaviour, company from token only, KV isolation, settings cache, invitation accept and wrong-person accept, admin-only tools, demotion and removal on the next call, physical separation of the two databases, identical not-found, queries without a WHERE clause, no-company connections, registry and settings permissions, tenant key and envelope helpers.
- The step 6 data matrix passes on the shared **and** the dedicated database and still catches its three planted bugs.
- All 154 tests pass; typecheck is clean.
- Not verified: a real second Neon database, real Hyperdrive routing, deploy, Claude and ChatGPT.

## Step 10: skills and the company playbook

- `company_playbook` is a business table like the others: `org_id`, RLS ENABLE + FORCE with `USING` and `WITH CHECK`, column-level UPDATE (never `org_id`), no DELETE.
- The company-playbook skill is built per request from the verified company's row (`src/skills.ts`). `skills/list`, `skills/get` and `resources/read` take no company: a URI that is not one of the caller's own skills is simply unknown (invalid params), the same answer as for a made-up one.
- Every skill result is `cacheScope: "private"`. The skill's version and digest change on every save, so a client that approved the old text must approve again.
- Text an admin types is stored as data and rendered into the skill as JSON-quoted values under a heading that says they are data. Frontmatter never contains admin text. Logs carry field names and counts only.

## Step 11: per-user state in a Durable Object

- **Name.** Each user's object is named `org:<orgId>:user:<userId>` by `tenantObjectName`, from the verified token only. No tool takes an object name, company or user as input, so a caller cannot reach another user's draft or rate counter. The same person in two companies has two separate objects.
- **Draft order.** Held in the object, strongly consistent (no `await` between read and write inside a method). `submit_draft` claims the draft (token, 60 s expiry), saves the order through `forTenant` (company set per transaction, row-level security), and clears the draft only after the save. A failed save releases the claim and keeps the draft.
- **Rate limit.** Every write tool checks a per-user sliding window (default 20 calls a minute, `WRITE_LIMIT_PER_MINUTE`) before touching data. Refused calls are not counted, reads are never limited, and if the object cannot be reached the write is refused (fails closed).
- **Alarm.** Drafts untouched for 24 hours are removed, and old rate entries are trimmed, so idle users keep nothing.
- **Tests.** `tests/state/worker.test.ts` runs real Durable Objects: naming, isolation between users and companies, draft flow, double submit, rate limit (including 30 parallel calls), alarm and eviction.

## Step 12: background imports on a queue

- **Envelope.** Every message on `order-imports` carries the tenant envelope (`orgId`, `userId`, `requestId`) taken from the verified token by `bulk_import_orders`. The consumer parses it with `parseEnvelope`'s schema and drops a message without a valid one. No tool input names a company, user or queue.
- **Data.** `imports` and `import_rows` carry `org_id` with forced row-level security, like every business table. The consumer opens its transaction with `forTenant` for the envelope's company, so a message can only ever write into that company. The import must also have been started by the user in the envelope.
- **Authority at run time.** Right before each batch is written, the consumer reads the person's current membership and role from the database. A removed or demoted person gets the import marked `refused` with a fixed reason, nothing more is written, and the message is acknowledged. Starting an import needs an admin role, and the consumer checks that again. The dead-letter handler only records rows as failed (no business data), so it needs no import right.
- **Idempotency.** `import_rows` has the primary key `(org_id, import_id, row_no)`. A batch runs in one transaction that locks the import row first, skips rows already recorded and writes the order and its record together, so a redelivered or retried message never creates a second order.
- **Tests.** Cross-tenant tests on real Postgres (`tests/imports/imports.test.ts`, plus the data matrix covering both new tables) and Worker tests for the tools and the consumer (`tests/imports/worker.test.ts`), including a demotion and a removal in the middle of an import.

## Step 13: the sales report Workflow

- **Envelope.** `start_sales_report` passes the verified tenant envelope (`orgId`, `userId`, `requestId`) as the Workflow's params. The Workflow validates it first; a run without a valid envelope ends as errored before touching any data. No tool input names a company or user.
- **Data.** Every step reads and writes through the tenant router and `forTenant` for the envelope's company, so row-level security applies. `sales_reports` carries `org_id` with forced RLS. The report id is the Workflow instance id, and the row records who started it.
- **Who sees a run.** `get_report_status` shows a run to its starter, or to an admin of the same company. Anyone else (another member, another company) gets the same "not found" answer as for a missing id, and the Workflow is only asked about its own state after the ownership check.
- **Authority at run time.** The starter's membership is re-checked at the start and again before the report is saved. Right before publishing, the Workflow reads from the database that the starter is still a member AND that the approver (the verified caller of `approve_report`, carried in the event) is still an admin of that company. If either has lost the right, the report is marked `refused` with a fixed reason and nothing is published. An approver who is an admin of another company does not count.
- **Idempotent steps.** Reads change nothing. Saving, publishing and closing are guarded UPDATEs (`WHERE status = ...`), so a retried step cannot move a finished report backwards or publish twice.
- **Tests.** Real Postgres tests (`tests/reports/reports.test.ts`, plus the data matrix with the new table) and Worker tests (`tests/reports/worker.test.ts`) that run the real Workflow in the test runtime, including demoting the approver and removing the starter while it waits.

## Step 14: Tasks

- **Task id.** The task id is the Workflow instance id (the report id). It is a random UUID, so it cannot be guessed. A malformed id, a missing id, another member's task and another company's task all get the same answer, "Unknown task." (invalid params), so ids cannot be probed.
- **Ownership.** `tasks/get` and `tasks/cancel` look the report up through `forTenant` for the verified company (row-level security), then apply the same rule as `get_report_status`: the starter, or an admin of the same company. `tasks/update` is stricter: only the starter may answer the task's question, never an admin for them.
- **Answers.** The confirmation answer is sent to the Workflow together with the verified caller's user id, never an id taken from the request. The Workflow cancels the report if the answerer is not the starter, if the starter is no longer a member, or if the answer is no or malformed. Keys that are not outstanding are ignored.
- **Who is asked.** A report started as a task (`generate_sales_report` from a client that declares the Tasks extension) asks for confirmation above `LARGE_REPORT_ORDERS` orders. Runs started by `start_sales_report` never wait on a question nobody can answer.
- **Statuses.** Task messages and errors are fixed sentences built from the report's status, never from tool input or another company's data. Task writes (`tasks/update`, `tasks/cancel`) count against the per-user write limit.
- **Tests.** `tests/tasks/tasks.test.ts` (real Workflow runs for the confirmation flow, JSON-RPC calls for the three methods) and the new transitions in `tests/reports/reports.test.ts`.

## Step 15: Events

- **Recording.** An event row is written in the same transaction as the change it describes, through `forTenant` for the verified company. `events` has `org_id`, forced row-level security, and is append only for the connector (no `UPDATE`, no `DELETE`). Event ids are deterministic and unique per company (`evt_order_created_<n>`, `evt_threshold_<month>_<threshold>`), so recording one twice is a no-op, and the threshold event is recorded once per company, month and threshold even when orders arrive at the same moment.
- **What an event carries.** Ids, numbers and the customer's name. No contact details, no text a person typed.
- **Reading.** `events/poll`, `events/list` (the catalog) and `list_recent_events` read only through the verified company's transaction. No request names a company or a person. A cursor is opaque and only a position, so a cursor from another company shows nothing of that company.
- **Subscriptions** live in the caller's own `UserState` object (`org:<orgId>:user:<userId>`). The subscription id is derived from the verified company, person, URL, event name and arguments, so `events/unsubscribe` can only remove the caller's own. At most 10 per person; each lasts at most a day unless refreshed.
- **Endpoints.** A new subscription (or a new secret) is verified with a signed one-time challenge before anything else is sent. Callback URLs must be public `https` host names (no IP addresses, no `localhost` or internal names, no user name, standard port); redirects are never followed; an endpoint's reply is never copied into an error, only a category (`timeout`, `http_5xx`, ...).
- **Delivery.** Queue messages carry the tenant envelope and the event id, not the data. The consumer reads the event back for that company, lists that company's CURRENT members from D1, and posts only to those members' own subscriptions, so someone who left stops receiving at once and another company's subscribers never hear of the event. It runs as the service `events-delivery`, which can read events and post to subscribers and nothing else. Each subscription remembers the event ids it has received, so a redelivered message does not post twice; the message id is the event id.
- **Proof.** `tests/events/events.test.ts` (company isolation of poll, recent, subscribe and delivery), `tests/events/events.sql.test.ts` (RLS, append only, idempotence) and the SQL matrix (`events` read and write routes, forged insert for another company).

## Step 16: Security hardening

- **Permissions** come from one table and are checked with the role read from the database on every call, so a demotion takes effect on the next call. A token's scopes can only narrow that role.
- **Confirmations** are sealed with HMAC and bound to company, user, tool, arguments and an expiry, and each can be used once (the nonce is spent in the user's own `org:<orgId>:user:<userId>` object). A token from another person or company is refused.
- **Rate limits** are per person, in the person's own object, so one company's heavy use cannot block another's.
- **Audit lines** carry `orgId` and `userId` from the verified token, never from input.
- **Untrusted text** from one company is marked and cleaned before it reaches the model; it is never returned to another company because every read is already company-scoped.
- **Proof.** `tests/security/security.test.ts` (another person's or company's confirmation token refused, member refused every admin tool, counting per person) plus the earlier tenancy, imports, reports and events suites.

## Step 17: Testing and observability

- **Every log and span line carries `orgId` and `userId` from the verified token** (never from input) and a `requestId`, so a company's activity can be filtered out on its own. Queue and Workflow work keeps the starting request's `requestId`.
- **No company data in telemetry:** spans hold names, counts and durations, never SQL, arguments or results.
- **Evals run against a staging company** and never ask for destructive tools, so they cannot touch a client's data.
- **CI** runs the cross-tenant suites (`test/sql`, `tests/tenancy`, `tests/security`) on every push, as a separately named step.

## Step 18: Environments and releases

- **No tenant data or setting is shared between environments.** Staging and production have their own Neon branch, Hyperdrive, D1 auth database, KV namespace, Durable Objects, queues, Workflow and secrets. `tests/environments/config.test.ts` fails if any of them is shared. Staging holds test companies only.
- **A staging token is worthless on production**: different secrets, and a token is issued for one server URL (its audience).
- **Queues** are served by role, so staging's handler only ever reads staging's queues; the tenant envelope on each message is still re-checked before any data is touched.
- **Cross-tenant suite before every release:** the pipeline runs it first, and a failure stops the release before staging.
- **`/healthz`** shows the environment and release only: no company, user or setting.

## Step 19: The dashboard

- **One company per dashboard.** Every database panel runs in one read-only transaction with the company set from the verified token (row-level security); no argument names a company or user, and a test passes `org_id` and `user_id` as arguments to show they are ignored.
- **Personal panels are personal.** The draft order comes from the asking person's own Durable Object (`org:<orgId>:user:<userId>`), imports are listed by who started them, and reports are the person's own (or the company's, for an admin). Tests check that another person in another company sees none of it.
- **The forecast cannot borrow another company's history:** it reads the same row-level-secured tables (tested on Postgres with a second company).
- **The screen holds nothing.** The same `ui://` page is served to everyone; data arrives only through the tool.
- **Panel data carries people's text** (customer and product names), so the result is marked as untrusted data.
- **Evals** run against staging and are read-only.

## Step 20: Plans and usage

- **Plans are per company.** `company_billing`, `billing_refs` and `stripe_events` carry `org_id` with row-level security; the plan a request sees is the signed-in company's, read in its own transaction. `plans` is reference data without company data, and the connector can only read it.
- **Usage is per company.** The monthly count lives in a Durable Object named from the verified company (`org:<orgId>`), never from tool input, so one company's calls never count against another's.
- **The webhook has no signed-in company**, so the company comes only from our record of the Stripe id (`billing_refs`, tied to the company at checkout time). Stripe metadata is ignored. The lookup policy reveals one row for one exact id and cannot list or write.
- **A Stripe id cannot move between companies** (insert on conflict does nothing).
- **Only an admin can start an upgrade;** the role is read from the database on the request.
- **Billing always uses the shared database,** even for a company with its own database; its data stays in its own.
- **Background work re-checks the plan** from the database before each batch or step, as it does the role.

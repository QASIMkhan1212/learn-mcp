Live /mcp URL: https://learn-mcp-step-06.<YOUR-SUBDOMAIN>.workers.dev/mcp  (replace after `npm run deploy`)

# Step 06 notes: production data tools on Neon

Stockroom's sales server, made safe for real clients: Hyperdrive pooling, a least-privilege database role, row-level security (RLS) on every business table, paged list tools, and a transactional write tool.

## What changed from step 05

| Piece | What it does |
| --- | --- |
| `src/db.ts` | `hyperdriveConnect` (standard `pg` driver through Hyperdrive) and `forTenant(connect, orgId, fn, {readOnly})`, the only door to business data: BEGIN, `set_config('app.tenant_id', $1, true)`, run, COMMIT or ROLLBACK. |
| `db/migrations/0005_roles_and_row_level_security.sql` | Role `stockroom_connector` (no BYPASSRLS, no UPDATE/DELETE/TRUNCATE, no schema rights) and `ENABLE` + `FORCE` RLS with `USING` and `WITH CHECK` on all nine business tables (including the `staging` copies). |
| `src/data.ts` | `listOrders` (keyset pagination), `salesSummary`, `getOrder`, `createOrder`. No company in any `WHERE`: RLS supplies it. |
| `src/server.ts` | Eight tools. The four old ones now run inside `forTenant` (read-only transaction); four new: `list_orders`, `get_sales_summary`, `get_order`, `create_order` (the only write tool). |
| `wrangler.jsonc` | `HYPERDRIVE` binding. The `DATABASE_URL` secret is gone from the Worker. |
| `scripts/connector-password.ts` | Sets the connector role's password (`npm run db:connector-password`). |

## Why Hyperdrive, and what pooling changes

A Worker can start many times at once and a new Postgres connection costs a TCP + TLS + login round trip. Hyperdrive keeps warm pooled connections near the Worker, so requests reuse them and Postgres's connection limit is not exhausted. It hands a connection out **per transaction**, so the company is set with `set_config(..., true)` (transaction-local). A session-level `SET` would stay on the pooled connection and the next caller (another company) could inherit it (book lesson 19.9).

**Query caching is OFF** (`--caching-disabled`). A cache keys on the SQL text and parameters, not on `app.tenant_id`, so it could return one company's cached rows to another.

## Tools

- `list_orders`: filters `customer_id`, `product_id`, `from`, `to`; `limit` 1..50; `cursor`. Keyset pagination on `(ordered_at, order_id)` (fetches limit+1 to know if there is a next page). A forged cursor gets a recoverable error.
- `get_sales_summary`: `group_by` month, product or customer, sums done in SQL, max 50 groups.
- `get_order`: one order with its lines. A missing order and another company's order give the same message: `Order N was not found.`
- `create_order`: `customer_id`, optional `order_date` (not in the future), 1 to 20 lines. Order and lines are one transaction; the price is copied from `products.list_price` in SQL (no price input). Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`. Unknown ids give a recoverable message and nothing is saved. Order numbers count up per company under a per-company advisory lock.

None takes a company, user or SQL as input.

## Lesson 19.10 gaps closed

- Identical not-found (tested against a row that exists only in another company).
- No `SECURITY DEFINER` function, no non-`security_invoker` view, no materialized view; the matrix checks all three from the catalog.
- Connector role holds no `TRUNCATE`, `UPDATE` or `DELETE` (TRUNCATE ignores RLS). The owner is not used by the Worker.
- Logs and errors: database errors are logged as kind + SQLSTATE code only (a Postgres message can quote a row or host). `create_order` logs ids and counts, not rows. The model only sees a generic message.
- The company is in every key already (`org:<orgId>:...` convention from step 4); no KV or DO use in this step.

## The data matrix (`test/sql/matrix.ts`)

Acts as company A against every table and route, discovered from the catalog. It checks role attributes, RLS enabled + forced + policy with `USING` and `WITH CHECK`, A reads only A's rows, A cannot write rows for B, no TRUNCATE/UPDATE/DELETE right, no SECURITY DEFINER/plain view/matview, every route's output contains none of B's marker data, and a connection with no company set sees nothing after all traffic. It passes on the real schema and **catches each planted bug**:

1. a new table with no policy, read by a tool with no `WHERE` clause;
2. a write policy with no real `WITH CHECK` (A can insert a row for B);
3. a query outside `forTenant` that sets the company at session level, leaving it on the pooled connection.

(It also catches SECURITY DEFINER, a plain view, BYPASSRLS and TRUNCATE.) Note: in Postgres a `FOR ALL` policy with only `USING` reuses it as the check, so the matrix's plant is a policy with a permissive write rule instead; our policies still spell out `WITH CHECK`.

## Qasim: set up the database (do these yourself)

Neon branches: `step-06` (production, from your `step-05` branch) and `step-06-dev` (from `step-06`). In the Neon console create them with **Branches, Create branch**.

```bash
cd step-06-neon-production
cp .dev.vars.example .dev.vars          # then fill it in (owner string for the dev branch)
npm install --legacy-peer-deps
npm run db:migrate                      # applies 0005 to the branch in DATABASE_URL (run for dev, then for step-06)
openssl rand -base64 24                 # put the result in .dev.vars as CONNECTOR_PASSWORD
npm run db:connector-password
```

Then create Hyperdrive on the **production** branch with the **connector** role (not the owner), caching off:

```bash
npx wrangler hyperdrive create learn-mcp-step-06 --caching-disabled --connection-string="postgresql://stockroom_connector:<CONNECTOR_PASSWORD>@<host>/neondb?sslmode=require"
```

Paste the printed id over `00000000000000000000000000000000` in `wrangler.jsonc`, then:

```bash
npx wrangler login
npm run deploy
npm run db:seed -- <your-company-id>    # copies demo data into your company (owner connection)
```

Locally, `wrangler dev` uses `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.dev.vars` (connector role, dev branch).

Confirm requests use Hyperdrive: Cloudflare dashboard, Storage & Databases, Hyperdrive, `learn-mcp-step-06`, Metrics (connection and query counts rise as you call tools); `npx wrangler tail` shows no direct database host in logs; and the Worker has no `DATABASE_URL` secret at all, so Hyperdrive is the only route.

## Try in Claude

"Show my 5 newest orders", "Next page", "Sales by month", "Which customers bring in the most revenue?", "Create an order for customer <id> with 3 of product <id>", "Show order <number>". Save a screenshot of paging and of creating an order as `claude.png` in this folder.

ChatGPT: not tested (free plan has no custom MCP servers), so `chatgpt.png` is missing.

## Results

- `npm run typecheck`: no errors.
- `npm test`: 109 tests pass (37 in the Workers runtime with a stubbed driver, 72 on real Postgres via PGlite).
- Not verified (needs your accounts): deploy, real Neon/Hyperdrive behaviour (PGlite stands in for Postgres; `pg` over Hyperdrive is mocked in Worker tests), concurrent `create_order` numbering under load, Claude and ChatGPT.
- Tenant isolation: RLS forced on all tables, matrix passes and catches every planted bug.

Live /mcp URL: https://learn-mcp-step-21.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 21 notes: Capstone, Stockroom Inventory

Stockroom Inventory is a multi-tenant inventory and purchasing MCP app for small distributors and retailers. A stockroom worker asks "what is low?" and gets a stock table; a manager asks "how are we doing?" and gets a dashboard; either can draft, approve and receive purchase orders, with the right confirmations.

## Architecture

```mermaid
flowchart LR
  C[Claude / ChatGPT] -->|MCP, Streamable HTTP, OAuth token| W[Worker: /mcp]
  W --> A[Better Auth + D1: users, companies, roles]
  W --> G[guardTools: role, confirm, meter, audit]
  G --> T[26 tools + 5 React screens]
  T -->|forTenant: set_config app.tenant_id| H[Hyperdrive]
  H --> N[(Neon: 3NF tables, forced RLS)]
  T --> U[UserState DO: org:ORG:user:USER<br/>PO draft, rate limits]
  G --> M[CompanyUsage DO: org:ORG<br/>monthly calls, plan copy]
  S[Stripe test mode] -->|signed webhook| W
  W --> K[KV: settings cache, org:ORG:...]
```

Data (Neon, migrations `db/migrations/0001` to `0003`): `suppliers`, `products`, `stock_movements` (append-only; stock on hand is the SUM, never stored), `purchase_orders`, `purchase_order_lines`, `company_settings`, plus plans and billing tables. Every business row carries `org_id`; composite foreign keys include `org_id`, so a row cannot point at another company's row.

## What is core, and where

| Core requirement | Where it lives |
| --- | --- |
| Tools: products, stock, suppliers, purchase orders | `src/inventory.ts`, `src/server.ts` (annotations, recoverable errors) |
| Many companies, staff and manager | Better Auth organizations; manager = owner/admin, staff = member (`src/permissions.ts`) |
| Tenant isolation | forced RLS (`db/migrations`), `forTenant`, `org:<orgId>:` names, `test/sql/matrix.ts`, `tests/tenancy` |
| 3NF on Neon | `db/migrations/0002_inventory.sql` |
| Screens chosen from intent | stock table, reorder form, purchase-order card, KPI dashboard (+ plan screen), `widgets/src` |
| Security | `SECURITY.md`, `src/guard.ts`, `src/confirm.ts`, `tests/security` |
| Proven and observable | `npm test`, 25-prompt eval set in `evals/tools.json`, structured logs and spans |
| Production | `wrangler.jsonc` (staging and production), `.github/workflows/step-21-deploy.yml`, `RELEASE.md` |
| A price | `CLIENT.md` and the table below |

## Extras I chose (each justified)

1. **Self-serve billing (Stripe test mode).** *Need:* Stockroom sells to many small companies and cannot invoice each by hand. *Why simpler is not enough:* a fixed manual price cannot enforce limits or let a company upgrade on its own. *Running cost:* Stripe takes its fee only on real payments (nothing in test mode); the usage counter is one Durable Object per company (about 0.03 USD per active company per month at this size).
2. **Purchase-order draft in a per-user Durable Object.** *Need:* a worker builds an order over several messages ("add 10 rice… and 5 oil… now send it"). *Why simpler is not enough:* Worker memory is not allowed, KV can be a minute stale and two tabs could double-submit; the object is strongly consistent and `submit_po_draft` claims the draft once. *Running cost:* about 0.01 USD per active user per month.
3. **Directory pack (`DISTRIBUTION.md`).** *Need:* Stockroom gets customers by being listed where they already use Claude and ChatGPT. *Why simpler is not enough:* sharing a raw URL gives no review, no discoverability and no trust signal. *Running cost:* none beyond the time to prepare it.

## Extras I left out (one line each)

- **Semantic search (pgvector):** supplier and product names are short and exact; filters and `q` cover it, and embeddings would add cost and a failure mode.
- **Background imports (Queues, Workflows, Tasks):** a stockroom starts with 12 to a few hundred products; one `add_product` or a CSV later is enough, and nothing here runs longer than a request.
- **Events and notifications:** low-stock is visible in the reorder form on demand; pushing events needs client support that is still rolling out.
- **Skills over MCP:** the tool descriptions already carry the one procedure (reorder), so a skill would repeat them.
- **Dedicated databases per enterprise tenant:** the router is in the code from step 7, but no client here needs one yet; shared tables with forced RLS are cheaper.

## Monthly price and cost

| Item | Cost per month |
| --- | --- |
| Cloudflare Workers paid plan | 5 USD |
| Neon (Launch, shared by all tenants) | about 19 USD |
| Durable Objects, KV, D1 | under 2 USD at 20 companies |
| **Total running cost, 20 companies** | **about 26 USD** |
| Price: Pro, per company | 29 USD (5,000 calls) |
| Price: Team, per company | 79 USD (50,000 calls) |

Check the current Cloudflare and Neon price pages before quoting a client; the numbers above are estimates, not an invoice.

## Evaluation results

Run `npm run evals` against staging after deploy and paste the result here. Target: at least 85% (`evals/tools-baseline.json`).

- Date: `<fill in>`  Pass rate: `<fill in>`  Failures and what I changed: `<fill in>`

## Setup steps

1. Neon: a NEW project (or branch) for the capstone, plus a staging branch. Apply `db/migrations/0001` to `0003` with `npm run db:migrate` (and `:staging`). Set the connector password with `npm run db:connector-password`.
2. Cloudflare: create D1 databases for auth (production and staging), apply the Better Auth migrations in `migrations/`, create the two Hyperdrive configs per environment and put their ids in `wrangler.jsonc`.
3. Stripe test mode: two recurring prices (`STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`), a webhook to `/stripe/webhook`.
4. Secrets: `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (add `--env staging`).
5. `npm install && npm test`, then `npm run deploy:staging`, `npm run smoke`, `npm run deploy:production`.
6. Seed two sample companies with `npm run db:seed -- <company-id>` (one per sample user).

## Demo script (3 minutes)

1. (0:00) Sign in as Sana (staff). "What is running low?" shows the stock table.
2. (0:30) "Reorder what we need from Karachi Wholesale" shows the reorder form; create a purchase order.
3. (1:00) Open the order card; Sana tries to approve an order above the limit and is told a manager must.
4. (1:30) Switch to Moiz (manager): "How are we doing this month?" shows the dashboard. Approve the order and confirm.
5. (2:15) Show Company B's user asking for company A's product by id: not found. Show the cross-tenant test passing.
6. (2:45) Show `get_my_plan` and the limit message.

## Which service to sell first (required reading paragraph)

`<After reading "Sell the work, not the software" and the three pages after it, write a short paragraph here: which service you would sell first, to whom, and at what price per result.>`

## Links

- Project defence video: `<link>`
- Demo video (up to 3 minutes): `<link>`
- Screenshots: `claude.png` and `chatgpt.png` in this folder (at least 3 screens chosen from intent).

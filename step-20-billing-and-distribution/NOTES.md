Live /mcp URL: https://learn-mcp-step-20.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 20 notes: Billing and distribution

## What changed
- **Plans and billing in Neon** (`db/migrations/0014_billing.sql`): `plans` (three rows, read-only reference data), `company_billing`, `billing_refs` (Stripe ids tied to a company, with a one-row lookup policy for the webhook), `stripe_events`. All company tables have row-level security forced; no SECURITY DEFINER.
- **`src/billing.ts`**: plan reads, tool costs, Stripe test-key guard and Checkout call, signature verification, and the webhook rules (company from our record, once-only, ordered, ids cannot be taken over).
- **`src/company-usage.ts`**: the `CompanyUsage` Durable Object (`org:<orgId>`) counts the month's calls exactly and holds a copy of the plan.
- **`src/stripe-webhook.ts`** and **`src/billing-pages.ts`**: `POST /stripe/webhook`, and the static `/billing/success`, `/billing/cancel`, `/billing/upgrade` pages.
- **Tools:** `get_my_plan` (with the `plan-usage` screen, sixth on the same bundle) and `upgrade_plan` (admin only; URL-mode elicitation or a link). 34 tools in all. `start_sales_report` asks how much of the month it will use.
- **Guard:** `meter` runs for every tool call after confirmations; fails closed. Background tools need a paid plan.
- **Run-time plan check** in the import consumer and the report Workflow (a cancellation stops queued work at its next check).
- **Evals:** two new cases (`get_my_plan`, `upgrade_plan`). **Docs:** `BILLING.md`, `DISTRIBUTION.md`, `TEST-PLAN.md` rows.
- Tests: `tests/billing` (SQL on Postgres plus the whole Worker). The six attack tests the README asks for are in there. Full suite passes (see CHANGELOG).

## Setup
1. Neon: branch `step-20` from `step-19` (and `step-20-staging` from `step-19-staging`), then apply `0014_billing.sql` to each (and to any dedicated tenant database). New Hyperdrive configs and ids in `wrangler.jsonc`; queues and Workflow names as in step 18's notes.
2. Stripe **test mode**: two recurring prices; put their ids in `STRIPE_PRICE_PRO` / `STRIPE_PRICE_TEAM`; add a webhook endpoint `https://<worker>/stripe/webhook` (events `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`).
3. `npx wrangler secret put STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (and `--env staging`), plus the secrets from earlier steps.
4. `npm install`, `npm test`, deploy staging, then production.
5. Try it: use a free company until the limit, run `upgrade_plan`, pay with `4242 4242 4242 4242`, then `get_my_plan`. Save `claude.png` and `chatgpt.png` showing a limit reached and `get_my_plan` after the upgrade.

## Reflection (write your own after the manual pass)
- What would break if the webhook trusted metadata for the company?
- Why does the usage count live in a Durable Object and not in KV?

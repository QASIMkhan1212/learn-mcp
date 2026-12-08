# Billing, usage limits and upgrades

Carried from step 20 and adapted to this product. Stripe runs in **test mode only**: a key that is not `sk_test_`/`rk_test_` is refused, and a live-mode event is refused by the webhook.

| plan | calls per month |
| --- | --- |
| free | 200 |
| pro | 5,000 |
| team | 50,000 |

Each tool call costs 1, except `show_inventory_dashboard` 3, `show_reorder_form` 2 and `approve_purchase_order` 2. `get_my_plan`, `upgrade_plan` and `list_my_companies` cost nothing, so a company at its limit can still see its plan and upgrade (`TOOL_COST`, `src/billing.ts`).

How a call is checked: `guardTools` checks the role, then any confirmation, then `meter(tool)`, which asks the company's `CompanyUsage` Durable Object (`org:<orgId>`) to count the call. The object counts one call at a time, so parallel calls cannot pass the limit. If the plan cannot be read, nothing runs.

Upgrading: a manager calls `upgrade_plan`; the server creates a Stripe Checkout session, records it against the caller's company, and gives the link by URL-mode elicitation or as text. Only the signed `POST /stripe/webhook` changes the plan: company from our own record, each event once and in order, metadata ignored.

This product has no background jobs, so the plan's `background` flag is reserved and unused.

Setup: create two recurring test prices (`STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`), add a webhook for `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` with `wrangler secret put` (also `--env staging`), and apply `0003_billing.sql`.

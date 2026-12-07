# Billing, usage limits and upgrades (step 20)

Stripe runs in **test mode only**. A key that is not `sk_test_…`/`rk_test_…` is refused before any call is made (`isTestKey`), and a live-mode event is refused by the webhook.

## The three plans (table `plans`, migration `0014_billing.sql`)

| plan | calls per month | bulk imports and reports |
| --- | --- | --- |
| free | 200 | no |
| pro | 5,000 | yes |
| team | 50,000 | yes |

A company with no `company_billing` row is on **free**. Each tool call costs 1 call, except: searches 2, `add_policy_document` 5, `bulk_import_orders` 25, `start_sales_report` and `generate_sales_report` 50; `get_my_plan`, `upgrade_plan` and `list_my_companies` cost nothing, so a company at its limit can still see its plan and upgrade (`TOOL_COST` in `src/billing.ts`).

## How a call is checked

1. `guardTools` (step 16) checks the role, then any confirmation, then **`meter(tool)`** before the tool's own work.
2. `meter` asks the company's **`CompanyUsage` Durable Object** (named `org:<orgId>`) to count the call. The object runs one method at a time and `consume` has no `await` between reading and writing, so 20 parallel calls cannot pass a limit (tested). A refused call is not counted.
3. The object keeps a **copy of the plan**; Neon is the source of truth. The copy is refreshed from Neon when missing or older than 10 minutes, and overwritten by the webhook the moment the plan changes.
4. If the plan cannot be read, **nothing runs** (fail closed).
5. At the limit the answer says how much was used, when the count restarts, and who can upgrade, with a link (`/billing/upgrade`) that opens outside the chat.

`start_sales_report` also asks for a form-mode confirmation (the step 16 sealed `requestState`, or the two-call token) saying "this report uses 50 of your company's N calls this month" when it would take 10% or more of the limit. A declined or abandoned confirmation spends nothing.

## Upgrading

1. An **admin** calls `upgrade_plan` (a member is refused before Stripe is touched).
2. The server creates a Stripe Checkout session (subscription mode) and records its id in `billing_refs` **against the caller's company**. The company is never sent to Stripe: no metadata, no client reference.
3. A client that supports **URL-mode elicitation** gets the link as an elicitation (the client opens it outside the chat; it never shows a card form). Other clients get the link as text.
4. The person pays on Stripe's page (test card `4242 4242 4242 4242`). Coming back to `/billing/success` changes nothing.
5. Stripe calls **`POST /stripe/webhook`**. The plan changes only here.

## The webhook (`src/stripe-webhook.ts`, `src/billing.ts`)

- Signature checked on the **exact bytes** (`Stripe-Signature`: HMAC-SHA256 of `t.body`, constant-time compare, 5 minute tolerance), body limited to 256 KB.
- The company comes from **our own record** of the Stripe id (`billing_refs`), found with a one-row lookup policy (`app.billing_lookup`, no SECURITY DEFINER function). Metadata in the event is ignored.
- Each event is applied **once** (`stripe_events`, primary key company + event id). A duplicate re-syncs the plan copy and changes nothing else.
- An event **older than the newest applied** is recorded as not applied and ignored (`last_event_created`). Concurrent events for one company are serialised with `FOR UPDATE`.
- Events handled: `checkout.session.completed` (paid subscription), `customer.subscription.updated`, `customer.subscription.deleted`. Anything else answers 200 and is ignored. Unknown company: 200, nothing written. A failure after the signature check answers 500 so Stripe retries.
- Stripe ids (customer, subscription) are attached to the company that owns the Checkout session; an id that already belongs to another company cannot be taken over.

## Cancellation and background work

Bulk imports and reports are paid features. The queue consumer asks the **database** (not a copy) whether the company's plan still includes background work before each batch, and the report Workflow asks before it starts, before it saves and before it publishes. After a cancellation the next check refuses, records "plan ended" and does nothing further, alongside the role checks from steps 12 to 16.

## Setup (once per environment)

1. Stripe dashboard, **Test mode**: create two recurring products and copy their price ids into `STRIPE_PRICE_PRO` and `STRIPE_PRICE_TEAM` in `wrangler.jsonc` (prices are not secrets).
2. `npx wrangler secret put STRIPE_SECRET_KEY` (test key) and, after step 3, `npx wrangler secret put STRIPE_WEBHOOK_SECRET`. Add `--env staging` for staging.
3. Add a webhook endpoint `https://<worker>/stripe/webhook` with the three events above; copy its signing secret. Locally: `stripe listen --forward-to localhost:8787/stripe/webhook`.
4. Apply migration `0014_billing.sql` on every Neon database (the plan tables live in the shared one).
5. Deploy. The Durable Object class `CompanyUsage` is created by migration `v2` in `wrangler.jsonc`.

## Not done here

- Stripe Customer Portal (cancel and change plan on Stripe's page): cancel from the Stripe dashboard in test mode to try the cancellation path.
- Proration, trials, tax, invoices and live mode are out of scope. Limits are per company, not per user.

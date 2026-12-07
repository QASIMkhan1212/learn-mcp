# Distribution: listing Stockroom in the Claude and ChatGPT directories (step 20)

This is a **preparation** document: nothing has been submitted. Requirements change, so before submitting re-read the current pages: Claude's [submission](https://claude.com/docs/connectors/building/submission) and [review criteria](https://claude.com/docs/connectors/building/review-criteria), and OpenAI's current app/plugin submission guide. Items marked **verify** are ones I could not confirm from the repo alone.

## 1. Directory checklist

Source: the `build-mcp-app` skill's `directory-checklist.md`, plus this server's own state.

| Area | Requirement | Status |
| --- | --- | --- |
| Auth | OAuth (CIMD preferred, or DCR); no static tokens | Done: Better Auth OAuth, CIMD supported (step 4) |
| Transport | Remote streamable HTTP at `/mcp` | Done |
| Tool names | ≤ 64 chars, snake case | Done (34 tools, tested) |
| Tool annotations | `readOnlyHint` on readers; `destructiveHint`/`idempotentHint` on writers; `openWorldHint` where external | Done and tested in `test/workers/tools.test.ts`; `upgrade_plan` is `openWorldHint: true` |
| Annotation title | Directory expects a title per tool | **Verify**: titles are set on each tool (`title`); confirm the directory reads it from `annotations.title` or the tool's `title` |
| Read/write split | Clear separation, writes confirm | Done: admin and costly writes confirm (step 16); `upgrade_plan` leaves to Stripe's page |
| Prompt-injection safety | Untrusted text marked as data | Done (step 16, `UNTRUSTED_RESULTS`) |
| Widget layout | Height ≤ 500px, no nested scroll, 44px touch targets, AA contrast, both themes | **Verify** in both clients with screenshots (see `TEST-PLAN.md` section C) |
| Theming | Transparent background, `color-scheme`, host CSS variables | Done in `widgets` (CSS uses host tokens) |
| External links | Open through the host; list allowed origins | **Verify**: the plan screen's "About the plans" link and Stripe's checkout origin must be declared as allowed link origins |
| Helper tools | App-only tools hidden from the model | None needed |
| Payments | No card entry in the chat; checkout on the provider's page | Done: URL-mode elicitation or a link; tested |
| Rate limits and abuse | Documented limits | Done: plan limits, per-user read limit (step 16) |
| Data handling | Tenant isolation, audit, retention | Done (steps 7 to 17); retention policy text is in section 3 |
| Test account | Reviewer can sign in without payment | See section 4 |
| Screenshots | 3 to 5 PNGs, 1000px or wider, app response only | See section 5 |
| Support | Contact and issue address | Placeholder below |

**ChatGPT (plugins, custom MCP server):** the server uses only standard MCP and MCP Apps APIs, so the same URL works; OpenAI's listing asks for an app name, description, privacy policy and terms URLs, a support contact, example prompts, screenshots and a test account. **Verify** the current field list.

## 2. Listing text

- **Name:** Stockroom Sales Assistant
- **Short description:** Ask questions about your orders and sales, see dashboards, draft and place orders, import orders in bulk and run yearly sales reports, for your own company only.
- **Example prompts:** "How did we do last quarter?", "Who are our top 5 customers?", "Draft an order for Ada Traders: 20 of product 3.", "Which plan are we on and how much have we used?", "Start the 2025 sales report."
- **Support:** `<support email>` and `<issues URL>` (placeholders: fill in before submitting).

## 3. Privacy policy and terms (drafts, not legal advice)

> Have a lawyer review both before a real launch. Replace every `<placeholder>`.

### Privacy policy (draft)

**Who we are.** `<Company name>` ("Stockroom") provides an MCP server that lets an AI assistant work with your company's sales data. Contact: `<privacy email>`.

**What we process.** (1) Account data: name, email and company membership and role, through sign-in. (2) Your company's business data that you store with us: customers, products, orders, policy documents, settings. (3) Usage data: tool calls counted per company per month for plan limits, and security audit logs (who called which tool, when, the outcome; never the contents of orders or documents). (4) Billing: Stripe processes payments; we store only Stripe's ids and your plan and status, never card numbers.

**How we use it.** To provide the service to your company, enforce plan limits, secure the service and bill you. We do not sell data. We do not use your business data to train models.

**Separation.** Each company's data is isolated by company at the database level. Staff and other companies cannot read it through the service.

**Processors.** Cloudflare (hosting, storage), Neon (database), Stripe (payments), and the AI assistant you connect (it receives what its tools return in your chat). `<add any others>`.

**Retention and deletion.** Business data is kept while your company's account is active; on request we delete it within `<30>` days. Audit logs are kept `<90>` days. Contact `<privacy email>` to export or delete.

**Your choices.** You can disconnect the app in your assistant at any time and ask us to delete your data.

### Terms of service (draft)

1. **Service.** Stockroom provides the MCP server as is, to authorised users of a company account.
2. **Accounts.** The company is responsible for its members and their roles. Admins can change the plan.
3. **Plans and payment.** Plans, monthly call limits and prices are as shown at purchase. Subscriptions renew until cancelled; cancelling ends paid features (bulk imports and reports) at the next check. `<refund terms>`.
4. **Acceptable use.** No attempts to access another company's data, bypass limits, or overload the service.
5. **Your data.** You own your data. You grant us the right to process it only to provide the service.
6. **Availability and liability.** `<uptime statement>`. Liability is limited to the fees paid in the last `<12>` months, to the extent the law allows.
7. **Changes and termination.** We may update these terms with notice; either side may end the service at any time.
8. **Governing law.** `<jurisdiction>`.

## 4. Test account plan for reviewers

- A dedicated **review company** on a **separate Neon branch** with synthetic data only (a year of fake orders, two customers, one policy document), on the **Pro** plan so every tool works, with a monthly limit high enough for a review.
- Two reviewer accounts with credentials given only in the submission form: `reviewer-admin` (role admin) and `reviewer-member` (role member), so reviewers can see the admin refusals.
- A second, empty company so isolation can be tried.
- Stripe stays in **test mode** and the reviewer is told the test card (`4242 4242 4242 4242`); no real payment is ever needed. Reset the data and usage after each review.
- Note for reviewers: `upgrade_plan` opens Stripe's own page; the plan changes seconds after payment.

## 5. Screenshots to capture (1000px or wider, response area only, no prompt text)

1. `get_my_plan`: the plan screen with usage (Claude).
2. The dashboard answering "How did we do last quarter?".
3. A limit message with the upgrade link (Claude and ChatGPT: also saved as `claude.png` and `chatgpt.png`).
4. `upgrade_plan` opening Stripe Checkout, then `get_my_plan` showing the new plan.
5. An admin confirmation (for example removing a member) asking first.

## 6. Still missing before I could submit

- A real **company name, support email, privacy and terms URLs** (the drafts above need hosting at public URLs and a legal review).
- The **live `/mcp` URL** and the Stripe test products, webhook and secrets (see `BILLING.md`).
- The **screenshots** (they need the deployed server and a real client).
- **Verify** the items marked above (annotation title field, allowed link origins, widget size in both clients, OpenAI's current field list).
- A **reviewer account** set up on the review company, and confirmation that the staging evals meet the pass rate (steps 17 to 19).
- A decision on whether to list **Claude**, **ChatGPT** or both first.

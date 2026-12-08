# Distribution: listing Stockroom Inventory in the Claude and ChatGPT directories

A **preparation** document: nothing has been submitted. Requirements change, so re-read Claude's [submission](https://claude.com/docs/connectors/building/submission) and [review criteria](https://claude.com/docs/connectors/building/review-criteria) and OpenAI's current app guide first. Items marked **verify** could not be confirmed from the repo.

## Checklist

| Area | Requirement | Status |
| --- | --- | --- |
| Auth | OAuth (CIMD preferred); no static tokens | Done (Better Auth) |
| Transport | Remote Streamable HTTP at `/mcp` | Done |
| Tools | names ≤ 64 chars; annotations; read/write split | Done, tested (26 tools) |
| Destructive actions | confirm first | Done: approve, cancel, settings, remove member |
| Prompt injection | untrusted text marked as data | Done (`UNTRUSTED_RESULTS`) |
| Widgets | height ≤ 500px, AA contrast, both themes, 44px targets | **Verify** with screenshots in both clients |
| Payments | no card entry in chat | Done: URL-mode elicitation or link |
| Test account | reviewer can sign in without payment | see below |
| Privacy policy, terms, support | public URLs | **Missing**: needs a real company name and hosting |

## Listing text
- **Name:** Stockroom Inventory
- **Short description:** Ask about stock, reorder what is low, and draft, approve and receive purchase orders, for your own company only.
- **Example prompts:** "What is running low?", "Reorder what we need from Karachi Wholesale.", "Show this month's inventory dashboard.", "Approve purchase order 12.", "Which plan are we on?"

## Reviewer test account
A review company on a separate Neon branch with synthetic stock, on the Pro plan; accounts `reviewer-manager` and `reviewer-staff` (credentials only in the submission form); a second empty company to try isolation; Stripe in test mode (card `4242 4242 4242 4242`).

## Screenshots (1000px or wider, response only)
1. Stock table for "what is low?". 2. Reorder form. 3. Purchase-order card with Approve. 4. KPI dashboard. 5. A confirmation before approving.

## Privacy and terms
Draft both before submitting and have them reviewed by a lawyer. Say what is stored (account, company data, per-company call counts, audit lines without contents), that companies are isolated at the database level, the processors (Cloudflare, Neon, Stripe and the assistant the person connects), and retention and deletion (`<30>` days on request).

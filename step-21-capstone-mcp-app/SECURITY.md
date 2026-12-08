# Threat model: Stockroom Inventory

Assets: each company's stock, supplier prices and purchase orders; the right to spend (approve orders); sign-in tokens; the Stripe plan.
Actors: staff, manager, a member of another company, a person who was removed, a malicious supplier or colleague writing notes, an attacker with no account, a prompt-injected model.

| # | Threat | Control | Test |
| --- | --- | --- | --- |
| 1 | Company A reads or writes company B's data | forced RLS per transaction, composite FKs, company only from the token, no id input | `test/sql/matrix.test.ts`, `tests/tenancy` |
| 2 | Token meant for another service is replayed | token audience (resource) checked on every request; 401 with discovery otherwise | `test/workers/auth.test.ts` |
| 3 | Staff approves a large order or cancels, changes settings, removes people | role read from the database each call; approval limit enforced in the handler; admin tools refuse staff with no query run | `test/workers/tools.test.ts` |
| 4 | Removed or demoted user keeps acting | membership and role re-checked on the next call | `tests/tenancy/worker.test.ts` |
| 5 | Model (or injected text) triggers a destructive action | confirmation (sealed `requestState` or two-call token) for approve, cancel, settings, remove; one-time use | `tests/security/security.test.ts` |
| 6 | **Injection** through supplier names, product names, order notes | those results are cleaned of invisible characters, marked as data (`stockroom/untrusted-data`), and never used to build a confirmation prompt | `tests/security/security.test.ts` (supplier and order notes) |
| 7 | Stock tampering (edit or delete history) | movements are append-only; the connector role has no UPDATE or DELETE | `test/sql/matrix.ts` |
| 8 | Two sales race and stock goes negative | advisory lock per company and product, check inside the transaction | `test/sql/db.test.ts` |
| 9 | Abuse and cost (loops, heavy reads) | per-person write and read limits, plan monthly limit, fail closed if the plan cannot be read | `tests/security`, `tests/billing` |
| 10 | Forged Stripe event grants a plan | signature on the exact bytes, company from our own record, each event once and in order | `tests/billing` |
| 11 | Secrets leak | secrets only via `wrangler secret`; `.dev.vars` ignored; test-mode Stripe keys only; logs never carry arguments, results or SQL | `tests/security/repo.test.ts`, `tests/observability` |
| 12 | No trail after an incident | one audit line per call: who, tool, outcome, release | `tests/observability` |

Least privilege: the Worker connects as `stockroom_connector` (no BYPASSRLS, column-level UPDATE only where needed). Residual risks: a manager can approve a bad order after confirming; supplier text can still mislead a person reading it (it is only marked, not removed); live Stripe is out of scope.

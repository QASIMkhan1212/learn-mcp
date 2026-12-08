# Tenancy in Stockroom Inventory

One Worker serves many companies. The company comes only from the verified token, chosen when the person connects. No tool takes a company or user id, and there is no switch-company tool (`list_my_companies` tells the person to reconnect).

| Layer | Rule | Where |
| --- | --- | --- |
| Identity | company, user and role resolved once per request; membership and role re-checked on every request | `src/tenant.ts`, `src/index.ts` |
| Database | every business row has `org_id`; RLS enabled AND forced; `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`; the company is set per transaction by `forTenant`; the connector role has no BYPASSRLS, no UPDATE on stock, no DELETE anywhere | `db/migrations`, `src/db.ts`, `test/sql/matrix.ts` |
| Relations | composite foreign keys include `org_id`, so a product, supplier or order line cannot reference another company's row | `0002_inventory.sql` |
| Stock | derived from append-only `stock_movements`; writes take an advisory lock per company and product, so two sales cannot take stock below zero | `src/inventory.ts` |
| Names | KV keys, Durable Object names and log fields start `org:<orgId>`; the draft is `org:<orgId>:user:<userId>`, the usage counter `org:<orgId>` | `src/tenant.ts` |
| Roles | manager (owner/admin) vs staff (member). Any member approves a PO up to the company's approval limit; above it only a manager. Cancel, settings, invite and remove are manager-only | `src/permissions.ts`, `src/server.ts` |
| Confirmations | `requestState` is sealed and bound to company, user, tool and arguments; the prompt text is built from arguments only, never from stored text | `src/confirm.ts` |
| Results | anything another person typed (names, notes) is cleaned of hidden characters and marked as data | `src/guard.ts` |

Proof: `npm test` runs `test/sql` (a real Postgres with two companies and a planted-bug matrix) and `tests/tenancy` (Worker tests across companies). A cross-tenant leak fails the step.

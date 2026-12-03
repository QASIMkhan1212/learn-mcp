Live /mcp URL: https://learn-mcp-step-07.<YOUR-SUBDOMAIN>.workers.dev/mcp  (replace after `npm run deploy`)

# Step 07 notes: multi-tenancy

Stockroom's server now routes each company to the right database and manages company membership and settings. The reasoning is in `TENANCY.md`.

## What changed from step 06

| Piece | What it does |
| --- | --- |
| `src/tenant.ts` | `TenantContext`, `tenantKey`, `tenantObjectName`, `TenantEnvelope` (`parseEnvelope`). |
| `src/router.ts`, `src/tiers.ts` | Looks up the company's tier (KV cache 60 s), picks the shared Hyperdrive or the company's dedicated one from an allowlist, fails closed. |
| `db/migrations/0006_*.sql` | `tenants` registry and `company_settings`, both with forced RLS; the connector can only read `tenants`, and may update only the settings columns. |
| Tools (12 in total) | New: `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin), `remove_member` (admin). |
| `/accept-invitation` page | The invitee accepts with Better Auth's own endpoint. |
| Scripts | `db:migrate:all` (every `DATABASE_URL*`), `db:set-tier`, `db:connector-password -- --all`. |
| `wrangler.jsonc` | Second Hyperdrive `HYPERDRIVE_ENTERPRISE`, KV `CONFIG` (auto-created on first deploy). |
| `tests/tenancy/` | The cross-tenant suite (45 tests). |

## Qasim: do these yourself

Shared tier works exactly like step 6 (use branch `step-07`, created from `step-06`, plus `step-07-dev`).

```bash
cd step-07-multi-tenancy
cp .dev.vars.example .dev.vars          # fill in
npm install --legacy-peer-deps
npm run db:migrate                      # applies 0006 to the shared database
```

To try the enterprise tier you need a second database (a second Neon branch or project, e.g. `step-07-enterprise`):

```bash
# in .dev.vars add DATABASE_URL_ENTERPRISE=<owner string of the second database>
npm run db:migrate:all                  # same migrations on both
npm run db:connector-password -- --all  # connector role password in both
npx wrangler hyperdrive create learn-mcp-step-07 --caching-disabled --connection-string="postgresql://stockroom_connector:<pw>@<shared-host>/neondb?sslmode=require"
npx wrangler hyperdrive create learn-mcp-step-07-enterprise --caching-disabled --connection-string="postgresql://stockroom_connector:<pw>@<enterprise-host>/neondb?sslmode=require"
```

Paste the two ids into `wrangler.jsonc` (`HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE`), then `npx wrangler login` and `npm run deploy`. To move a company to the enterprise database: seed it there (`DATABASE_URL_ENTERPRISE` with `npm run db:seed`, adapted for that variable), then `npm run db:set-tier -- <companyId> enterprise HYPERDRIVE_ENTERPRISE`. Without any enterprise company, the second Hyperdrive is simply unused (you still need an id in the file for deploy to pass; reuse the first config's id if you want to skip the second database for now).

Confirm routing: in the Cloudflare dashboard, Hyperdrive, each config's Metrics: queries for a shared company rise on the first config only, and for the enterprise company on the second.

## Try in Claude

"Which companies am I in?", "Show company settings", "Set the currency to PKR" (admin), "Invite friend@example.com", open the link signed in as that friend, then reconnect the connector and choose the new company. "Remove friend@example.com". Save a screenshot as `claude.png`. ChatGPT: not tested (free plan), so `chatgpt.png` is missing.

## Results

- `npm run typecheck`: no errors. `npm test`: 154 tests pass (45 in `tests/tenancy/`).
- Not verified (needs your accounts): a real second Neon database and Hyperdrive routing, deploy, Claude and ChatGPT. Optional SSO prompt skipped.
- Tenant isolation: cross-tenant suite passes; matrix passes on both tiers.

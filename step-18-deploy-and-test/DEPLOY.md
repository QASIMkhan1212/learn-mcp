# Setting up staging and production

Two Workers, two of everything. Do **staging first**, test, then repeat for production. Commands run in this folder. Production is the top level of `wrangler.jsonc`; staging is `--env staging`.

| | staging | production |
| --- | --- | --- |
| Worker | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Neon branch | `step-18-staging` (from `step-17`, test data only) | `step-18` (from `step-17`) |
| Hyperdrive (caching off) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| D1 auth database | `learn-mcp-auth-staging` | `learn-mcp-auth` |
| KV, Durable Objects | created per Worker on first deploy | same |
| Queues | `order-imports-staging`, `stockroom-events-staging` (+ `-dlq`) | `order-imports`, `stockroom-events` (+ `-dlq`) |
| Workflow | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Local settings file | `.staging.vars` | `.production.vars` |
| Deploy | `npm run deploy:staging` | `npm run deploy:production` |

`tests/environments` fails if staging and production ever share a database, Hyperdrive, queue or Workflow.

## 1. Neon and Hyperdrive

1. In Neon create the branches above. In each, the `stockroom_connector` role already exists from step 6 (no `BYPASSRLS`).
2. Put each branch's **owner** connection string in its own file (`.staging.vars`, `.production.vars`) as `DATABASE_URL=...`, then `npm run db:migrate:staging` and `npm run db:migrate:production`. Seed the staging branch with a test company (`npm run db:seed`).
3. Create each Hyperdrive with the **connector** connection string of its own branch and `--caching-disabled` (commands are in the comments of `wrangler.jsonc`). Replace the ids in `wrangler.jsonc` with the ones printed, for both bindings (`HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`) in each environment. If you have no enterprise database, point the second at the same branch as the first **within that environment only**.

## 2. Queues

```bash
npx wrangler queues create order-imports-staging && npx wrangler queues create order-imports-staging-dlq
npx wrangler queues create stockroom-events-staging && npx wrangler queues create stockroom-events-staging-dlq
# production (skip any that already exist from steps 12 and 15)
npx wrangler queues create order-imports && npx wrangler queues create order-imports-dlq
npx wrangler queues create stockroom-events && npx wrangler queues create stockroom-events-dlq
```

A queue has one consumer. Deploying this step's production Worker moves the production queues' consumer from step 17's Worker to this one; that is expected, and the reason to delete earlier steps' Workers once they are graded.

## 3. Secrets (per environment, never committed)

Generate a different value for each environment: `openssl rand -base64 32`.

```bash
for name in BETTER_AUTH_SECRET REQUEST_STATE_SECRET; do npx wrangler secret put $name --env staging; npx wrangler secret put $name; done
```

Also set any other secret from earlier steps (for example the Neon owner string used by `seed`, if you keep it as a secret) in both. Staging and production must not share a secret: a staging token or confirmation must be worthless on production. Tokens are also bound to the server URL (their audience), which is a second wall.

## 4. First deploy and D1

```bash
npm run deploy:staging
npx wrangler d1 migrations apply learn-mcp-auth-staging --env staging --remote
npm run smoke -- https://learn-mcp-step-18-staging.<YOUR-SUBDOMAIN>.workers.dev staging
```

Then the same for production (`npm run deploy:production`, `npx wrangler d1 migrations apply learn-mcp-auth --remote`, smoke with `production`).

## 5. Custom domain (production)

Needs a domain whose DNS is on Cloudflare. In `wrangler.jsonc` uncomment `routes` with your hostname (for example `mcp.<your-domain>`), `npm run deploy:production`, and use `https://mcp.<your-domain>/mcp` as the connector URL. Remove and re-add the connector in Claude and ChatGPT: tokens issued for the old URL no longer match. Keep staging on its `workers.dev` URL.

## 6. GitHub Actions (CI/CD)

`.github/workflows/step-18-deploy.yml`: test (with the cross-tenant suite) → deploy staging → eval gate → **your approval** → deploy production (and an automatic rollback if its smoke test fails).

1. Settings → Environments: create `staging` and `production`. In `production`, add yourself under **Required reviewers**.
2. Settings → Secrets and variables → Actions → **Secrets**: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `ANTHROPIC_API_KEY`, `EVAL_MCP_TOKEN` (a test admin's token on **staging**), `DATABASE_URL_STAGING`, `DATABASE_URL_PRODUCTION`.
3. **Variables**: `STAGING_URL` and `PRODUCTION_URL` (no trailing slash).
4. Use a Cloudflare API token limited to this account and to editing Workers, D1, KV, Queues and Hyperdrive. Never your global key.

`EVAL_MCP_TOKEN` is short-lived: before a release, sign in as the staging test admin and refresh the secret. If the secret is missing the eval gate **fails**; it is never skipped.

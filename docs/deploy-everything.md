# Deploy everything: accounts, setup and order of work

Your own accounts only. Use bootcamp-only accounts, Stripe in **test mode**, and never put a secret in a file in git.

## 0. One-time setup (about 45 minutes)

1. **Tools on your computer:** Node 22+, Git, GitHub Desktop, and in each step folder `npm install`. Log in once: `npx wrangler login`.
2. **Cloudflare account** (free plan works for steps 1 to 11). Workers Paid (5 USD/month) is needed from **step 12** (Queues) and for Workflows (step 13+). Turn it on only when you reach step 12, and cancel after grading.
3. **Neon account** (free plan). Create ONE project called `stockroom` (region near you). Note the owner connection string of the default branch.
4. **Stripe account**, switch to **Test mode** (step 20 and 21 only).
5. **Anthropic API key** (only for `npm run evals`, steps 17+). Set a small spend limit.
6. Install the Neon CLI (`npm i -g neonctl`, then `neonctl auth`) to make branches in one command.

## 1. The order, step by step

For every step: `cd step-NN-<name>`, `npm install`, `npm test`, then follow its `NOTES.md` Setup section, `npm run deploy`, open `https://learn-mcp-step-NN.<your-subdomain>.workers.dev/mcp` in the MCP Inspector, then connect it as a custom connector in Claude (Settings, Connectors) and ChatGPT (Plugins, custom MCP server), take `claude.png` and `chatgpt.png`, put the live URL on the first line of `NOTES.md`, commit and push in GitHub Desktop.

| Steps | What to create first | Commands / secrets |
| --- | --- | --- |
| 01 | nothing | `npm run deploy` |
| 02, 03 | KV namespace `NOTES` | `npx wrangler kv namespace create NOTES`, paste the id in `wrangler.jsonc` (if deploy does not auto-create it) |
| 04 | D1 `learn-mcp-auth` (+ KV) | `npx wrangler d1 create learn-mcp-auth` (paste `database_id`), `npx wrangler secret put BETTER_AUTH_SECRET` (`openssl rand -base64 32`), `npx wrangler d1 migrations apply learn-mcp-auth --remote` |
| 05 | Neon branch `step-05` | `neonctl branches create --name step-05`; run `npm run db:migrate` and `npm run db:seed -- <your-company-id>` with the OWNER string in `.dev.vars`; secrets `BETTER_AUTH_SECRET`, `DATABASE_URL` |
| 06 | Neon branch `step-06` from `step-05`, Hyperdrive | `npm run db:connector-password`, then `npx wrangler hyperdrive create stockroom-step-06 --connection-string="postgres://stockroom_connector:<password>@<host>/neondb?sslmode=require"`; paste the Hyperdrive id into `wrangler.jsonc`; secret `BETTER_AUTH_SECRET` (no `DATABASE_URL` any more) |
| 07 to 10 | new branch + new Hyperdrive per step (`step-07`..`step-10`) | same as step 06; step 8 needs the Workers AI binding (nothing to create) and `npm run embed` once (needs `CLOUDFLARE_ACCOUNT_ID` and a Workers AI API token in `.dev.vars`); step 10 adds nothing new |
| 11 | branch `step-11` | Durable Objects are created by the deploy (migration in `wrangler.jsonc`), also set `REQUEST_STATE_SECRET` from step 16 on |
| 12 | branch `step-12`, **Workers Paid**, queues | queue names are in `wrangler.jsonc`: `npx wrangler queues create <name>` for the main queue and the dead-letter queue |
| 13, 14 | branches | Workflows are created by the deploy |
| 15 | branch `step-15` | events queue as in the step README |
| 16 | branch `step-16` | secret `REQUEST_STATE_SECRET` (`openssl rand -base64 32`, different from the auth secret) |
| 17 | branch `step-17` | `npm run evals` needs `.dev.vars`: `ANTHROPIC_API_KEY`, `EVAL_MCP_URL`, `EVAL_MCP_TOKEN` (a bearer token of a TEST admin) |
| 18, 19 | branches `step-NN` and `step-NN-staging`; D1, KV, Hyperdrive, queues for **staging and production** | every resource twice; `npm run deploy:staging` then `deploy:production`; secrets with and without `--env staging` |
| 20 | branches `step-20`, `step-20-staging`; Stripe | two recurring TEST prices (ids into `STRIPE_PRICE_PRO` and `STRIPE_PRICE_TEAM` in `wrangler.jsonc`), webhook `https://<worker>/stripe/webhook` with events `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, secrets `STRIPE_SECRET_KEY` (`sk_test_`) and `STRIPE_WEBHOOK_SECRET` |
| 21 | a NEW Neon project or branch (`capstone`) + `capstone-staging`; new D1 (prod and staging); Hyperdrive x2 | apply migrations `0001` to `0003` with `npm run db:migrate`, set the connector password, same Stripe setup, secrets `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` |

Branching from the previous step in one command: `neonctl branches create --name step-07 --parent step-06`. Remember the connector password belongs to the role, so set it again on each new branch only if the step's NOTES say so.

## 2. If time is short (deadline 13 Dec, 11:59 PM PKT)

The form asks only for the last step completed and its live URL, but each step is judged from the fork. Minimum sensible path:

1. Deploy 01 to 04 today (no Neon needed; about 1 hour).
2. Do the Neon steps 05 to 10 in one sitting (branching is instant).
3. Pay for Workers Paid only for steps 12 to 21.
4. Record the defence videos at the milestones you reach (4, 8, 10, 15, 18, 21).
5. Finish with the step 21 demo video and the form.

## 3. After each deploy

- Smoke test: `npm run smoke -- <url> production` (steps 18+).
- Delete or pause what you do not need after grading: extra Neon branches, Hyperdrive configs, queues. See `docs/costs-and-cleanup.md`.

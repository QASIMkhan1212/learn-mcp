Live /mcp URL: https://learn-mcp-step-18.<YOUR-SUBDOMAIN>.workers.dev/mcp

Project defence video: <PASTE YOUR LINK HERE> (up to five minutes: it works, one tool end to end, one tenant-isolation decision, one change you made; see SUBMITTING.md section 10)

# Step 18 notes: Deploy and test

## What changed
- `wrangler.jsonc`: production is the top level, `env.staging` is a full second set of bindings with its own names and ids. `ENVIRONMENT` var and a `version_metadata` binding.
- `src/environments.ts`: `environmentOf`, `releaseOf`, `queueRole` (queues are matched by role, so each environment's handler serves its own queues). `GET /healthz` returns `{ ok, environment, version }` and nothing else. Audit lines carry `environment` and `version`.
- `.github/workflows/step-18-deploy.yml` (repo root): test → deploy staging → eval gate → manual approval → deploy production, with a smoke test and an automatic rollback.
- `scripts/smoke.ts` (`npm run smoke`), the eval gate (`npm run evals` now exits 1 below `evals/tools-baseline.json`).
- Docs: `DEPLOY.md` (set up both environments), `RELEASE.md` (checklist, gradual rollout, rollback, practice-rollback log), `TEST-PLAN.md` (every tool and widget in three clients; a test fails if a tool is missing from it), `CHANGELOG.md`.
- Tests: `tests/environments` (staging and production share no store; pipeline order; gate; healthz; queue roles; test-plan coverage). 447 tests in all. Two flaky assertions from step 16 were fixed (a changed token character could equal the original).
- No migration. Neon branches `step-18` and `step-18-staging` come from `step-17`.

## Setup
Follow `DEPLOY.md` in order: Neon branches, Hyperdrive, queues, secrets (different values per environment), first deploy and D1, then the GitHub environments and secrets. Then run `TEST-PLAN.md` on staging and production, and the practice rollback in `RELEASE.md`.

## What is yours to do
Deploy, fill in `TEST-PLAN.md`, record the practice rollback, add the defence link above, and save `claude.png` and `chatgpt.png` showing the production server passing the plan.

## Limits
The pipeline and environment config are tested as files, not by deploying to Cloudflare from here. The eval gate needs a short-lived staging token in a secret. Gradual rollout is documented but not automated.

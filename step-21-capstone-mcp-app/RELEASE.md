# Release checklist and rollback

## Before a release
- [ ] `npm run typecheck` and `npm test` pass (SQL, tenancy and Worker projects).
- [ ] New migrations applied to staging first (`npm run db:migrate:staging`); they are additive (no destructive change in the same release as the code that needs it).
- [ ] `npm run deploy:staging`, then `npm run smoke -- <staging url> staging`.
- [ ] `npm run evals` against staging meets the pass rate (`evals/tools-baseline.json`); result pasted in `NOTES.md`.
- [ ] Manual pass in Claude and ChatGPT on staging: the five screens and one confirmation.
- [ ] Cross-tenant suite green with at least two sample companies.

## Release
1. Merge to `main`; CI deploys staging, smoke-tests it, then waits for approval.
2. Apply migrations to production, then `npm run deploy:production`, then `npm run smoke -- <production url> production`.
3. Watch logs for `outcome":"exception"` and `plan_limit` spikes for 15 minutes (release `version` is on every audit line).

## Rollback
- Code: `npm run versions:production` to find the previous version, then `npm run rollback:production` (and `rollback:staging`).
- Database: migrations are additive, so the previous code still works against the new schema; do not drop columns in the same release. If a migration itself is wrong, write a new forward migration.
- Stripe: if billing misbehaves, remove the webhook endpoint in the Stripe dashboard; plans stay as last applied.
- After a rollback, record what happened in `CHANGELOG.md`.

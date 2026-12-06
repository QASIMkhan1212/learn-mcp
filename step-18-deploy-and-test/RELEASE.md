# Releasing

## Versions

- Every `wrangler deploy` makes a **version** with an id. `GET /healthz` and every audit log line (`version`) say which one is running. List them: `npm run versions:production`.
- Write each release in `CHANGELOG.md` (date, what changed, database migration yes/no, version id after deploy).
- **Database changes go in two steps** (expand, then contract) so the code that is still running keeps working while the new code goes out: first add the column or table (a release), then, one release later, drop what nothing uses. A rollback of the Worker does **not** roll back the database, so a migration must work with both the old and the new code.

## Checklist (copy it into each release's notes)

Before
- [ ] Tests, the cross-tenant suite and the typecheck pass in CI
- [ ] `CHANGELOG.md` updated; migration reviewed (works with the old code too)
- [ ] Deployed to **staging** by the pipeline; `npm run smoke` passed
- [ ] Eval gate passed (pass rate at or above `evals/tools-baseline.json`)
- [ ] `TEST-PLAN.md` sections A, D and the tools you changed pass on staging in claude.ai, Claude Desktop and ChatGPT
- [ ] Nobody else is mid-release (the pipeline runs one at a time)

Release
- [ ] Approve the `production` job in GitHub (you are the reviewer)
- [ ] Smoke test of production passed (the job runs it); note the version id from `/healthz`

Gradual rollout (for a risky change)
- [ ] `npx wrangler versions upload` instead of deploy, then `npx wrangler versions deploy <new>@10% <old>@90%`; watch the logs below for 15 minutes; raise to 50%, then 100%. Note that Durable Object and Workflow changes take effect for everyone at once.

After (first 30 minutes; see `OBSERVABILITY.md`)
- [ ] Logs: filter `event = tool_call` and `version = <new>`; compare the share of `outcome = error` and `exception` with the previous version
- [ ] Logs: `span db.transaction` with `ok: false`, `db_error`, `import_batch_error`, `event_delivery_error`
- [ ] Traces: a tool call end to end; `ms` of the slowest tools has not jumped
- [ ] Queues: backlog drains; the dead-letter queues are empty
- [ ] One real tool call from Claude and from ChatGPT

## Rolling back

When the numbers above get worse, or a company reports a break, **roll back first, investigate second**.

```bash
npm run versions:production          # find the previous version id
npm run rollback:production          # back to the previous version (add a version id to choose one)
npm run smoke -- https://<production-url> production
```

Rolling back changes the code only. Secrets, bindings and data stay. If the bad release included a migration, check the old code still works with the new schema (that is what expand-then-contract guarantees); never run a destructive migration to "undo".
The pipeline rolls back by itself if the production smoke test fails.

## Practice rollback (do this once, on staging, and record it)

1. `npm run versions:staging` and note the current version id from `/healthz`.
2. Make a harmless change (for example a tool description), `npm run deploy:staging`; `/healthz` shows a new id.
3. `npm run rollback:staging`; `/healthz` shows the earlier id again. Time it.
4. Record below.

| date | environment | from → to (version ids) | time taken | notes |
| --- | --- | --- | --- | --- |
| | staging | | | |

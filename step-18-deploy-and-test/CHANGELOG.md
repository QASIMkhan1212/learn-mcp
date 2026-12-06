# Changelog

## Step 18
- Staging and production environments (separate Worker, D1, Neon branch, Hyperdrive, KV, queues, Workflow, secrets).
- `GET /healthz`; `environment` and `version` on every audit line.
- CI/CD: test → staging → eval gate → approval → production, with rollback on a failed smoke test.
- No database migration.

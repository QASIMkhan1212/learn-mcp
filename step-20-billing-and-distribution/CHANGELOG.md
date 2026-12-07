# Changelog

## Step 20: billing and distribution
- Plans (free, pro, team) in Neon, per-company billing rows, Stripe Checkout (test mode) and a signed webhook that applies each event once and in order.
- Per-company monthly usage in the `CompanyUsage` Durable Object; every tool call is checked first; limit messages carry an upgrade link.
- `get_my_plan` (with the `plan-usage` screen) and `upgrade_plan` (admin only, URL-mode elicitation or link). 34 tools, 6 screens.
- Background work (imports, reports) needs a paid plan and re-checks it at run time.
- `DISTRIBUTION.md` and `BILLING.md`. 525 tests pass.

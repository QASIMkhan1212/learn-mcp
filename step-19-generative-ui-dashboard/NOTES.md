Live /mcp URL: https://learn-mcp-step-19.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 19 notes: Generative UI dashboard

## What changed
- **`show_dashboard`** (`src/dashboard.ts`, `src/server.ts`): one read-only tool, one screen, eight panels the model chooses from (`kpis`, `revenue_trend`, `forecast`, `top_products`, `top_customers`, `draft_order`, `imports`, `reports`) and six periods. Quarters follow the company's fiscal year start month. The forecast is a straight-line estimate that says so, and says when there is not enough history.
- **Widget library** (`widgets/src/ui.tsx`): Panel, Kpi, DataTable, BarChart, Progress, StatusBadge. The orders table and sales chart now use it; `dashboard.tsx` is the new screen (a fifth `ui://` page on the same bundle).
- **Intent mapping:** the tool description, `monthly-sales-review` skill (version 2) and `DASHBOARD.md` agree on which question gets which tool and screen.
- **Evals:** `evals/dashboard.json` (20 prompts with expected tool, periods, panels and screen, five of them "not the dashboard"), run with `npm run evals -- --set dashboard`; CI gates the release on it (`dashboardMinPassRate` in `evals/tools-baseline.json`). `evals/manual-dashboard.md` is the table for Claude and ChatGPT.
- **CI:** `.github/workflows/step-19-deploy.yml` (same pipeline as step 18, plus the dashboard eval).
- Tests: `tests/dashboard` (dates, fiscal quarters, forecast, panel SQL on Postgres; the tool through the whole Worker). 479 tests in all. A render check of the screen in light, dark and phone width found no horizontal overflow and led to a wider label for "(forecast)".
- No migration. Neon branches `step-19` (and `step-19-staging`) come from step 18's.

## Setup
1. Neon: branch `step-19` from `step-18` (and `step-19-staging` from `step-18-staging`). Update `.dev.vars`, Hyperdrive ids in `wrangler.jsonc` (new Hyperdrive configs named `learn-mcp-step-19` and `-staging`), the queues are shared with step 18 (see DEPLOY notes in step 18; delete step 18's Workers once graded) and secrets for both new Workers (`BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, different per environment).
2. `npm install`, `npm test`, `npm run deploy:staging`, then production through the pipeline.
3. Seed the staging company with several months of orders so the forecast has history (at least 4 of the last 6 complete months).
4. Run the 20 prompts in `evals/manual-dashboard.md` in claude.ai (or Desktop) and ChatGPT. Save `claude.png` and `chatgpt.png` showing two different intents producing two different screens in each client (for example "How did we do last quarter?" and "What's on my plate?").

## Reflection (write your own after the manual pass)
`DASHBOARD.md` has where generative UI helps and where a fixed UI is better, from the design. Replace this section with what you saw: which prompts picked the wrong panels, and what you changed in the tool description or skill to fix them.

## Limits
Not deployed from here, so the screens were checked by rendering them with sample data, not inside Claude or ChatGPT. The forecast is a straight line through the last six months: it ignores seasonality. The screen has no filters on purpose (it is read-only and holds no data).

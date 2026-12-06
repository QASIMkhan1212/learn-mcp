# Changelog

## Step 19
- `show_dashboard`: one tool and one screen with eight model-chosen panels and six periods (fiscal-year aware), including a plainly labelled forecast.
- Widget library (`widgets/src/ui.tsx`); orders table and sales chart rebuilt on it.
- `monthly-sales-review` skill version 2 (intent table); dashboard eval set (20 prompts) and its CI gate.
- No database migration.

## Step 18
- Staging and production environments, CI/CD with eval gate and approval, `/healthz`.

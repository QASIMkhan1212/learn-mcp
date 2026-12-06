---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company with Stockroom's tools. Pull the numbers, pick the right screens and write a short summary with recommendations. Use when the user asks how sales went, for a monthly or quarterly review, or what to do next.
metadata:
  version: "2"
---

# Monthly sales review

Follow these steps in order. Every tool here already works only on the signed-in company's data, so you never need, and must never ask for, a company or user id.

## 1. Pick the period

Use the month the user names. If they name none, use the most recent complete month in the data (get it from step 2, not from your own sense of the date). Dates are `YYYY-MM-DD`; `from` and `to` are inclusive.

## 2. Pull the numbers

1. Call `show_dashboard` with the period (`last_month`, `last_quarter`, `year_to_date` ...) and the panels the question needs. For a review use `kpis`, `revenue_trend` and `top_products` (add `top_customers` if the user asks who). This shows ONE dashboard screen in clients that show screens, and the same numbers as text everywhere else. The KPIs already compare with the previous period of the same length.
2. Need a specific month or date range that the periods do not cover? Call `get_sales_summary` with `group_by: "month"` (the trend, to find the month), then with `group_by: "product"` and `"customer"` and `from`/`to` set to the month. This shows a **bar chart**.
3. Call `list_orders` with the same `from`/`to` (limit 20) to see the biggest recent orders. This shows an **orders table**. Page with `nextCursor` only if the user asks for more.

If a call returns no rows, say that the period has no sales instead of guessing.

### Which screen for which question

| The person asks | Call |
| --- | --- |
| "How did we do last quarter / this year?" | `show_dashboard`: kpis + revenue_trend + top_products |
| "Show me last quarter's sales forecast", "where are we heading?" | `show_dashboard`: forecast (+ kpis). The forecast is a straight-line estimate and says so: repeat that caveat, never present it as a promise |
| "Who are our best customers?" | `show_dashboard`: top_customers (period year_to_date unless they name one) |
| "What is on my plate?", "any work waiting?" | `show_dashboard`: draft_order + imports + reports |
| "Revenue by product for March" | `get_sales_summary` (group_by product, from/to) |
| "Show me the latest orders" | `list_orders` |
| "I want to enter an order" | `show_order_form` |

Choose the fewest panels that answer the question. Do not add panels "just in case".

## 3. Add the company's own rules

If the `company-playbook` skill is available, read it and compare the month's revenue with the monthly revenue target. Quote the company's product terms exactly as written when you mention them. If it is not available, say you could not check against the company's targets.

## 4. Use the screens, then say what they show

The dashboard, chart or table is already on the user's screen. Do not repeat every number. Say the two or three things that stand out: the change from the previous month, the top product and customer, and any single order that is unusually large. If the user wants to enter an order after the review, call `show_order_form`.

## 5. Write the review

Use the shape in `references/report-template.md`. Keep it under 200 words. Give 2 or 3 recommendations, each tied to a number you saw. Do not invent numbers, customers or products.

## What this skill never does

- It never creates, changes or deletes anything. A review is read-only.
- It never says a sign-off has happened. Only people sign off.

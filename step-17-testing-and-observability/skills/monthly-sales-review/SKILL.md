---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company with Stockroom's tools. Pull the numbers, pick the right screens and write a short summary with recommendations. Use when the user asks how sales went, for a monthly or quarterly review, or what to do next.
metadata:
  version: "1"
---

# Monthly sales review

Follow these steps in order. Every tool here already works only on the signed-in company's data, so you never need, and must never ask for, a company or user id.

## 1. Pick the period

Use the month the user names. If they name none, use the most recent complete month in the data (get it from step 2, not from your own sense of the date). Dates are `YYYY-MM-DD`; `from` and `to` are inclusive.

## 2. Pull the numbers

1. Call `get_sales_summary` with `group_by: "month"` and no dates, to see the trend and find the month. This shows a **bar chart** in clients that show screens.
2. Call `get_sales_summary` with `group_by: "product"` and `from`/`to` set to the month, then again with `group_by: "customer"`, to see who and what drove it.
3. Call `list_orders` with the same `from`/`to` (limit 20) to see the biggest recent orders. This shows an **orders table** in clients that show screens. Page with `nextCursor` only if the user asks for more.

If a call returns no rows, say that the period has no sales instead of guessing.

## 3. Add the company's own rules

If the `company-playbook` skill is available, read it and compare the month's revenue with the monthly revenue target. Quote the company's product terms exactly as written when you mention them. If it is not available, say you could not check against the company's targets.

## 4. Use the screens, then say what they show

The chart and the table are already on the user's screen. Do not repeat every number. Say the two or three things that stand out: the change from the previous month, the top product and customer, and any single order that is unusually large. If the user wants to enter an order after the review, call `show_order_form`.

## 5. Write the review

Use the shape in `references/report-template.md`. Keep it under 200 words. Give 2 or 3 recommendations, each tied to a number you saw. Do not invent numbers, customers or products.

## What this skill never does

- It never creates, changes or deletes anything. A review is read-only.
- It never says a sign-off has happened. Only people sign off.

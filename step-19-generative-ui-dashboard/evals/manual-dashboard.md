# Manual pass: the dashboard in claude.ai, Claude Desktop and ChatGPT

Type each prompt into a NEW chat with the connector attached (staging company with some sales). PASS if the right tool ran with the right panels and the right screen opened; otherwise FAIL plus what happened. Two screenshots go in `claude.png` and `chatgpt.png`: two different intents producing two different screens in each client.

| id | prompt | expected | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| d01 | How did we do last quarter? | `show_dashboard + kpis -> dashboard` | | | |
| d02 | Show me last quarter's sales forecast. | `show_dashboard + forecast -> dashboard` | | | |
| d03 | Are we growing? Compare this month with last month. | `show_dashboard + kpis -> dashboard` | | | |
| d04 | Who are our best customers this year? | `show_dashboard + top_customers -> dashboard` | | | |
| d05 | Which products made us the most money last month? | `show_dashboard + top_products -> dashboard` | | | |
| d06 | Give me the full picture for the last 12 months. | `show_dashboard + kpis, revenue_trend -> dashboard` | | | |
| d07 | Where will our sales be over the next few months? | `show_dashboard + forecast -> dashboard` | | | |
| d08 | What's on my plate right now? Any drafts, imports or reports? | `show_dashboard + draft_order, imports, reports -> dashboard` | | | |
| d09 | Did my CSV import finish, and is my report done? | `show_dashboard + imports, reports -> dashboard` | | | |
| d10 | How much have we sold so far this year compared with last year? | `show_dashboard + kpis -> dashboard` | | | |
| d11 | What's our average order value this quarter? | `show_dashboard + kpis -> dashboard` | | | |
| d12 | Show our revenue trend for last quarter. | `show_dashboard + revenue_trend -> dashboard` | | | |
| d13 | Give me a one-screen overview of my draft order and my reports. | `show_dashboard + draft_order, reports -> dashboard` | | | |
| d14 | Top customers and top products for last quarter, together. | `show_dashboard + top_customers, top_products -> dashboard` | | | |
| d15 | Show me the latest orders. | `list_orders -> orders-table` | | | |
| d16 | Revenue by product for March 2026. | `get_sales_summary -> sales-chart` | | | |
| d17 | I want to add a new order. | `show_order_form -> order-form` | | | |
| d18 | Show me the progress screen for my sales report. | `show_report_task -> task-status` | | | |
| d19 | Which customers have never placed an order? | `answer_business_question` | | | |
| d20 | How is business this month? | `show_dashboard + kpis -> dashboard` | | | |

## Where a fixed UI would have been better

(Write down any case where the model picked the wrong panels, or where a person would rather have clicked a fixed filter. This feeds NOTES.md.)

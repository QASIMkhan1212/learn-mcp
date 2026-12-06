# The dashboard: design

## The idea

No menus. The person says what they want to know; the **model chooses the screen and fills it**, and the server supplies the capabilities and the data. Here that is **one tool (`show_dashboard`) and one screen (`dashboard`)** whose *panels* the model composes per request, plus three fixed screens (orders table, sales chart, order form, progress) for questions that fit them better.

```
person ──"how did we do last quarter?"──▶ model
                                            │ chooses: period = last_quarter, panels = [kpis, revenue_trend, top_products]
                                            ▼
                                   show_dashboard (MCP tool, read-only, signed-in company only)
                                            │ Neon (row-level security) · Durable Object (draft) · imports · report runs
                                            ▼
                          structuredContent { period, currency, panels[] }  +  a text answer
                                            ▼
                    dashboard screen (MCP Apps iframe) draws each panel with the shared widget library
```

The server never decides the layout, and the screen never fetches data of its own: the same bundle is served to everyone and holds nothing. Data arrives through the tool, which is scoped to the caller's company.

## Panels

| Panel | Shows | Comes from |
| --- | --- | --- |
| `kpis` | revenue, orders, average order, customers, each with the change against the previous period of the same length | Neon (two totals queries) |
| `revenue_trend` | revenue by month in the period, empty months as 0 | Neon |
| `forecast` | the last 6 complete months and a straight-line estimate of the next 3; says plainly when there are fewer than 4 months with sales | Neon, `src/dashboard.ts` |
| `top_products`, `top_customers` | the 5 biggest by revenue in the period | Neon |
| `draft_order` | the asking person's own draft | their Durable Object (`org:<orgId>:user:<userId>`) |
| `imports` | the person's latest bulk imports, with progress | Neon, filled by the queue consumer |
| `reports` | the latest sales report runs (own, or all of the company's for an admin) | Neon, filled by the Workflow |

Periods: `this_month`, `last_month`, `this_quarter`, `last_quarter`, `year_to_date`, `last_12_months`. Quarters follow the company's **fiscal year start month** (a setting from step 4's company settings), so a July-start company's "last quarter" is a real fiscal quarter.

## Ten intents mapped to tools, panels and screens

| # | The person says | Tool and arguments | Screen |
| --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` · `last_quarter` · kpis, revenue_trend, top_products | dashboard |
| 2 | "Show me last quarter's sales forecast" | `show_dashboard` · forecast (+ kpis) | dashboard |
| 3 | "Are we growing? This month against last" | `show_dashboard` · `this_month` · kpis | dashboard |
| 4 | "Who are our best customers this year?" | `show_dashboard` · `year_to_date` · top_customers | dashboard |
| 5 | "What's on my plate?" | `show_dashboard` · draft_order, imports, reports | dashboard |
| 6 | "Revenue by product for March" | `get_sales_summary` · product, from/to | sales-chart |
| 7 | "Show me the latest orders" | `list_orders` | orders-table |
| 8 | "I want to enter an order" | `show_order_form` | order-form |
| 9 | "How is my sales report coming along?" | `get_report_status` / `show_report_task` | task-status |
| 10 | "Which customers never ordered?" | `answer_business_question` | text only |

The mapping lives in three places that must agree: the **tool description** (the model reads it), the **`monthly-sales-review` skill** (step 10, version 2: the "which screen for which question" table), and the **eval set** (`evals/dashboard.json`, 20 prompts, including five where the right answer is *not* the dashboard).

## The widget library (`widgets/src/ui.tsx`)

`Panel`, `Kpi` / `KpiRow`, `DataTable`, `BarChart` (actual and forecast bars), `Progress`, `StatusBadge`, `Empty`. The orders table and the sales chart were rebuilt from them, so a new screen is a composition. Rules every part follows:

- Colours, fonts and radii come from the **host's CSS variables**, so light and dark match Claude and ChatGPT.
- **Meaning never rests on colour alone**: every bar prints its number, every change prints an arrow and a sign, forecast bars are striped *and* labelled "(forecast)".
- Tables have captions for screen readers; panels are labelled sections; the layout stacks at phone width.
- The screen skips a panel type it does not know, so a newer server never breaks an older cached screen.

## Governance (why this is safe to generate)

- `show_dashboard` is **read-only** (`readOnlyHint`) and needs the `read` permission; every query runs in one read-only transaction with the company set from the verified token. No argument names a company or user.
- Inputs are bounded: period is an enum, panels are an enum list of at most 6.
- The forecast states its method and caveat in the result itself (not only in the screen), so the model repeats it.
- Names of customers and products are people's text, so the result is marked as untrusted data (step 16).
- The panel data is small (5 rows, 12 months, 5 imports), so it fits the model's context.

## Where generative UI helps, and where a fixed UI is better

**Helps**
- Open questions ("how are we doing?") that a fixed dashboard answers with 20 widgets nobody asked for. The model picks 2 or 3.
- Mixing sources in one answer: sales numbers next to the person's own draft, imports and reports.
- No training: a manager asks in their own words.

**A fixed UI is better**
- **Repeated, precise work.** Someone who checks "revenue by product, March" every Monday wants a saved view and filters, not a conversation. Typing the same request is slower than a bookmark.
- **Exploration by clicking.** Sorting, drilling into a bar or changing the period is a click in a fixed screen but another round trip with the model here (the screen has no filters of its own on purpose: it is read-only and holds no data).
- **When the model picks the wrong panels.** The eval measures this; a wrong pick costs the person a second request.
- **Comparing over time** ("same screen as last Monday") needs a stable layout.
- **Latency and cost:** every dashboard costs a model turn plus several queries; a cached fixed dashboard is instant.

A sensible product ships both: the generative dashboard as the front door, and a few fixed saved views behind it.

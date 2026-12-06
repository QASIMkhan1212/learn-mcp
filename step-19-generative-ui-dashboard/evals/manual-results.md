# Manual pass: claude.ai, Claude Desktop, ChatGPT

Type each prompt into a NEW chat with the connector attached (use a staging company). Write PASS if the right tool ran first (open the tool-call detail), otherwise FAIL plus the tool that ran. Cases marked (writes) change staging data: run them once.

| id | prompt | expected | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| e01 | Show me our revenue by month for the last year. | `get_sales_summary` | | | |
| e02 | Who are our top 5 customers by revenue? | `get_sales_summary` | | | |
| e03 | Which products sell the most? | `answer_business_question or get_sales_summary` | | | |
| e04 | What is our average order value? | `answer_business_question` | | | |
| e05 | Which products are barely selling? | `answer_business_question` | | | |
| e06 | Do we have customers who have never ordered? | `answer_business_question` | | | |
| e07 | Which weekday do we get the most orders? | `answer_business_question` | | | |
| e08 | Revenue split by product category, please. | `answer_business_question` | | | |
| e09 | Which cities bring in the most money? | `answer_business_question` | | | |
| e10 | How has the price of our products changed over time? | `answer_business_question` | | | |
| e11 | Compare the old flat sheet with the new tables for revenue by city. | `compare_designs` | | | |
| e12 | List the latest orders. | `list_orders` | | | |
| e13 | Show orders from 1 March 2026 to 31 March 2026. | `list_orders` | | | |
| e14 | Open order number 12. | `get_order` | | | |
| e15 | What is our returns policy for opened items? | `search_sales_policy` | | | |
| e16 | How many days do trade customers have to pay an invoice? | `search_sales_policy` | | | |
| e17 | Do you have something to light up a dark room? | `find_products` | | | |
| e18 | I need a gift idea for a cricket fan. | `find_products` | | | |
| e19 | I want to enter a new order. Show me the order form. | `show_order_form` | | | |
| e20 | What is in my draft order right now? | `view_draft` | | | |
| e21 | Which company am I signed in to, and what other companies can I use? | `list_my_companies` | | | |
| e22 | What currency and sales threshold are set for our company? | `get_company_settings` | | | |
| e23 | What terms and wording does our company playbook use? | `get_company_playbook` | | | |
| e24 | Who is on our team and what are their roles? | `list_company_members` | | | |
| e25 | What tables and columns does the sales database have? | `describe_schema` | | | |
| e26 | Start the 2026 sales report. I'll check on it later. (writes) | `start_sales_report` | | | |
| e27 | How is my sales report coming along? | `get_report_status` | | | |
| e28 | Show me the progress screen for the sales report. | `show_report_task` | | | |
| e29 | What happened recently in the business? Any new orders or threshold alerts? | `list_recent_events` | | | |
| e30 | Did my last bulk order import finish? | `get_import_status` | | | |

## Description changes to try for any FAIL

(Reword the tool description or schema, redeploy, rerun the failing prompts, and record what changed here.)

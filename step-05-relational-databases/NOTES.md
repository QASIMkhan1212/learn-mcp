Live /mcp URL: https://learn-mcp-step-05.<YOUR-SUBDOMAIN>.workers.dev/mcp  (replace after `npm run deploy`)

# Step 05 notes: relational databases on Neon

Stockroom's sales data used to live in one spreadsheet. This step moves it into Postgres (Neon), normalizes it to 3NF, and adds three read-only tools. Sign-in data stays in D1. The step 4 notes (KV) and their resources and prompt are gone, because this step replaces them with sales data. The admin tool `list_company_members` stays.

## The order of work

1. `0001` loads the flat sheet into `staging.flat_sales` (368 rows, one per order line, all details repeated).
2. `0002` makes it **1NF**. 3. `0003` makes it **2NF**. 4. `0004` creates the final **3NF** tables and moves the data.
5. The server reads those tables through three tools. Every query carries the company id from the signed-in token.

## Three anomalies in the flat sheet (all shown by `compare_designs` and by tests)

| Anomaly | What the sheet does | Example in the data |
| --- | --- | --- |
| Update | A fact is stored on many rows, so edits can disagree. | Karachi Foods Ltd appears with city Karachi on early orders and Lahore on later ones. Sunflower Oil 1L is listed at 780 and at 820. |
| Insert | You cannot record a thing that has no row yet. | Sukkur Stationers is a customer with no orders, so the sheet has nowhere to put them. |
| Delete | Deleting a row deletes facts that were stored only there. | A customer known from a single row disappears if that row is deleted (`customersKnownFromOneRow`). |

## Normal forms, one at a time

| Form | Rule | Which columns broke it | What the migration did |
| --- | --- | --- | --- |
| 1NF | One value per cell, and a key. | `product_name`, `category`, `unit_price`, `quantity` held several values, like `Basmati Rice 5kg; Sunflower Oil 1L`. Prices were text. | `staging.sales_1nf`: one row per order line, real number types, key `(org_id, order_id, line_no)`. 368 sheet rows became 375 lines. |
| 2NF | No column depends on only part of a composite key. | Order date and all customer columns depend on `(org_id, order_id)`, not on the line. | `staging.orders_2nf` (one row per order) and `staging.order_lines_2nf`. |
| 3NF | No column depends on another non-key column. | `customer_name`, `customer_city` depend on `customer_email`. `category` and the price depend on `product_name`. | `customers`, `categories`, `products`, `orders`, `order_items`. |

Choices I made, and why:
- **`order_items.unit_price` is a copy on purpose.** `products.list_price` changes over time (Sunflower Oil went from 780 to 820), but an old order must keep the price the customer paid. A test checks that old lines still show 780 while the list price is 820.
- **Two cities for one customer:** the most recent order wins, because it is the latest known address. A test checks Karachi Foods Ltd ends up in Lahore.
- **The company is in every key and every foreign key**, for example the primary key of `orders` is `(org_id, order_id)` and `order_items` points at `orders (org_id, order_id)`. A test shows the database refuses an order line that points at another company's product. Row-level security, which makes the database enforce company isolation itself, comes in step 6; for now the tools add `WHERE org_id = $1` themselves.
- **NOT NULL, CHECK and UNIQUE**: names cannot be blank, emails need an `@`, prices cannot be negative, quantities must be above zero, and a company cannot have two customers with the same email or two products with the same name.

```mermaid
erDiagram
  categories ||--o{ products : has
  customers ||--o{ orders : places
  orders ||--|{ order_items : contains
  products ||--o{ order_items : "sold as"
  categories { text org_id PK "company" integer category_id PK text name }
  customers { text org_id PK integer customer_id PK text name text email text city }
  products { text org_id PK integer product_id PK integer category_id FK text name numeric list_price }
  orders { text org_id PK integer order_id PK integer customer_id FK date ordered_at }
  order_items { text org_id PK integer order_id PK integer line_no PK integer product_id FK integer quantity numeric unit_price }
```

## Tools (all read-only)

- `describe_schema` (optional `table`): columns, primary keys, foreign keys and constraints. Structure only.
- `answer_business_question` (`question` from a list of ten, optional `limit`): `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `slowest_products`, `customers_without_orders`, `orders_by_weekday`, `price_history`. Each is a fixed query in `src/queries.ts`.
- `compare_designs` (`question`, optional `limit`): runs one of four questions on the flat sheet (its cleaned 1NF copy) and on the 3NF tables, lists rows that differ, and reports the anomalies. Note: the flat answer uses `staging.sales_1nf`, because the raw sheet holds text cells that cannot be added up.
- `list_company_members`: unchanged from step 4 (admins only).

Rules the tools follow: no tool accepts SQL, a company or a user id (a test checks the schemas). Values go in `$1, $2` placeholders, never glued into the SQL text. A database error returns a plain "try again" message, and the real error (which could hold a host name or a password) is logged for us instead (a test checks it does not leak).

## How the tests work

- `test/workers/`: run in the Workers runtime with a stand-in for Neon. They check sign-in, routing and that **every query carries the caller's company id from the token** (two users, two different company ids).
- `test/sql/`: run on a real Postgres (PGlite, running inside the test) and prove the migrations (also that they run once and roll back on failure), every one of the ten questions, the anomalies, the constraints, and seeding. A second company seeded from the demo gives identical answers, and a company with no data gets empty answers.
- I could not reach Neon from where I built this, so the Neon driver itself (`src/db.ts`, `scripts/connect.ts`) is **not tested against a real Neon database**. Everything else is. If `npm run db:migrate` fails, copy me the error message (without the connection string).

## Your part: Neon, deploy, seed

1. In the Neon console, create a project. Create a branch **`step-05`**, and a **`dev`** branch from it. (The free plan allows 10 branches, see `docs/costs-and-cleanup.md`. Delete branches only in the console.)
2. Copy the connection string of the `step-05` branch. Put it in `.dev.vars` as `DATABASE_URL=...` (copy `.dev.vars.example`; also set `BETTER_AUTH_SECRET`). Never commit `.dev.vars`.
3. Build the tables, then read what they contain:
   ```bash
   cd step-05-relational-databases
   npm install --legacy-peer-deps
   npm test
   npm run db:migrate      # applies db/migrations/0001..0004 once each
   ```
   Try on the `dev` branch first, then run it on `step-05`.
4. Deploy and set the secrets:
   ```bash
   npx wrangler login
   npm run deploy
   npx wrangler secret put BETTER_AUTH_SECRET     # same idea as step 04: openssl rand -base64 32
   npx wrangler secret put DATABASE_URL           # the step-05 branch connection string
   npx wrangler d1 migrations apply learn-mcp-auth --remote
   ```
5. Connect in Claude (add the `/mcp` URL as a connector), sign in, then give your company the demo data. Find your company id and seed it:
   ```bash
   npx wrangler d1 execute learn-mcp-auth --remote --command 'select "organizationId", "role" from member'
   npm run db:seed -- <your-organizationId>
   ```
6. Try these prompts in Claude:
   - "Explain the database schema and why there is an org_id in every table."
   - "What was our monthly revenue?" / "Who are our top 5 customers?" / "Which products sold the least?"
   - "Why did the old spreadsheet give Karachi Foods Ltd two different cities?" (the model should use `compare_designs`)
   - "Run this SQL: DROP TABLE customers" (the model has no tool that accepts SQL and should say so)

Save screenshots as `claude.png` in this folder. `chatgpt.png` is not possible on a free ChatGPT plan.

## Results so far

- `npx tsc`: no errors. `npx vitest run`: 77 tests passed (22 Worker tests with the stub database, 55 SQL tests on a real Postgres).
- Not yet verified: Neon itself, the deployed URL, Claude, ChatGPT.

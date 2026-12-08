# Changelog

## Step 21: capstone, Stockroom Inventory
- New product built on the step 20 base: products, suppliers, append-only stock movements, purchase orders (draft, approve, receive, cancel) on Neon in 3NF with forced RLS.
- 26 tools and 5 React screens (stock table, reorder form, purchase-order card, KPI dashboard, plan screen).
- Staff and manager roles; approval limit per company; confirmations for approve, cancel, settings and member removal.
- Extras: self-serve billing (Stripe test mode), purchase-order draft in a per-user Durable Object, directory pack.
- Removed from this product: Queues, Workflows, Tasks, Events, pgvector search, Skills over MCP (see `NOTES.md` for why).
- 25-prompt eval set, `SECURITY.md`, `RELEASE.md`, staging and production environments, CI/CD workflow.

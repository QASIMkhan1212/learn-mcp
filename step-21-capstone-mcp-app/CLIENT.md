# Client file: Stockroom Inventory

> Fill the discovery, feedback and acceptance results from a real or classmate client. Everything marked `<…>` is yours to complete.

## 1. Discovery notes

Client: Stockroom (startup). First customer to pilot: `<a small distributor or retailer, real or role-played>`.

| Question | Answer |
| --- | --- |
| Who counts stock, and how often? | `<…>` |
| What goes wrong today (stock-outs, over-ordering, lost orders)? | `<…>` |
| Who may approve a purchase, and up to what amount? | `<…>` |
| How many products, suppliers, users? | `<…>` |
| What must never happen? | A person from one company seeing another company's stock or prices. |

## 2. Proposal

Stockroom Inventory lets staff see stock and draft orders by asking in Claude or ChatGPT, and lets managers approve spending. Scope: products, suppliers, stock movements, purchase orders (draft, approve, receive, cancel), a reorder form and a KPI dashboard. Out of scope: accounting, shipping, barcode scanning.

Delivery: staging for demo, then production; two sample companies for the pilot.

## 3. Price

| Plan | Per company per month | Includes |
| --- | --- | --- |
| Pro | 29 USD | 5,000 tool calls |
| Team | 79 USD | 50,000 tool calls |

Running cost estimate is in `NOTES.md` (about 26 USD for 20 companies, so the margin is positive from the first few companies). A one-off setup fee of `<…>` covers seeding the client's products.

## 4. Demo feedback

| Date | Who saw it | What they liked | What they asked to change | What I did |
| --- | --- | --- | --- | --- |
| `<…>` | `<…>` | `<…>` | `<…>` | `<…>` |

## 5. Acceptance tests

Each is passed or failed by the client, in Claude or ChatGPT, on staging.

| # | Test | Pass if | Result |
| --- | --- | --- | --- |
| 1 | Staff asks "what is running low?" | A stock table shows only low or out items with on-hand and reorder point. | `<…>` |
| 2 | Staff drafts and creates a purchase order for one supplier | The order has the right lines and total, status submitted. | `<…>` |
| 3 | Staff tries to approve an order above the approval limit | Refused with a clear message; a manager can approve it after a confirmation. | `<…>` |
| 4 | Receiving an order | Stock on hand rises by the received quantities and the order shows received. | `<…>` |
| 5 | A user of another company asks for this company's product or order | "Not found"; nothing from the other company appears. | `<…>` |

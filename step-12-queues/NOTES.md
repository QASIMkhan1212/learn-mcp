Live /mcp URL: https://learn-mcp-step-12.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 12 notes: bulk order import on Cloudflare Queues

## What changed
- Two tools (25 in total): `bulk_import_orders` (admins only) takes CSV text, checks the header and size, records an import in Neon, puts batches of 50 rows on the `order-imports` queue and returns an `import_id` at once. `get_import_status` shows rows done, rows failed (first 10, plus reasons counted) and rows waiting, for your own imports only.
- The same Worker is the **producer** (the tool) and the **consumer** (the `queue()` handler in `src/index.ts`, logic in `src/import-consumer.ts` and `src/imports.ts`). A second consumer on `order-imports-dlq` records the rows of messages that ran out of retries as failed.
- Migration `0010_order_imports.sql` adds `imports` and `import_rows` (forced row-level security). Run it on Neon branch `step-12` (copy of `step-11`) with the migrate script, as in earlier steps.
- CSV format: header `customer_id,order_date,product_id,quantity`; each line is ONE order with one line item; empty `order_date` means today. Limits: 500 rows and 100 KB per import. A sample with deliberately bad rows is in `data/sample-orders.csv`.

## How it works
- **Producer.** The import row is committed first, then `sendBatch` queues the messages, so the consumer always finds it. If the queue is down the import is marked `failed` and the tool says nothing was imported.
- **Consumer.** Per message: validate the body and tenant envelope, read the user's CURRENT role from D1, then in one Neon transaction (company set by `forTenant`): lock the import row, skip rows already recorded, check each row, create the order with the same `createOrder` as `create_order`, record the row, refresh the counts.
- **Idempotent.** `import_rows` is keyed by `(org_id, import_id, row_no)`, and orders and records are written in one transaction. A redelivered message skips rows it already recorded, so no duplicate orders.
- **Which errors retry.** A row that is wrong (not a number, unknown customer or product, future date) is recorded as a failed row and the batch carries on. A message that is invalid, an import that does not exist or belongs to someone else, an import already refused or finished: acknowledged and dropped (retrying cannot change the answer). Anything unexpected (Neon unreachable): the whole batch rolls back and the message is retried after 10, 20, 40 s; after 3 retries it goes to the dead-letter queue.
- **Authority at run time.** If the person who started the import is removed or demoted, the next batch is refused: the import becomes `refused` with a fixed reason, nothing further is written. Rows already written stay (they were allowed when written).
- Failure reasons are fixed sentences, never the CSV's own text, so a bad file cannot put instructions in front of the model through the status tool.

## Setup and deploy
1. Neon: create branch `step-12` from `step-11`, apply migrations, point `.dev.vars` and Hyperdrive at it (as in earlier steps).
2. Create the queues once: `npx wrangler queues create order-imports` and `npx wrangler queues create order-imports-dlq`. Check the Queues pricing page for what your plan includes.
3. `npm install`, `npm test`, `npm run typecheck`, `npm run deploy`.

## Try it in Claude and ChatGPT
1. "Import these orders: " and paste `data/sample-orders.csv`. Expect 5 good rows and 6 failed.
2. "Check on that import until it finishes." (it calls `get_import_status` until `finished` is true.)
3. "Show me why rows failed."
4. Demotion test: as admin start a larger import (paste the sample several times, up to 500 rows), change your role to member in the company, and check the status: later batches should show `refused`. (A small file finishes in seconds, so you may need a larger one.)
5. Dashboard: Workers & Pages, Queues, `order-imports` and `order-imports-dlq` to see backlog, consumers and dead-lettered messages.
6. Save `claude.png` and `chatgpt.png` here and tag `step-12-done` in GitHub Desktop.

## Looking ahead: file uploads
Today the CSV travels as text inside the tool call, so it passes through the model's context and must stay small (hence 100 KB). With MCP's experimental File Uploads extension the server would return an upload target instead, for example a pre-signed URL to Cloudflare R2 under the key `org:<orgId>:imports/<importId>.csv`, and the client would send the file straight there over HTTPS. `bulk_import_orders` would then take a file reference, the consumer would read the CSV from R2 in chunks, and the 500-row limit could grow. The envelope, the run-time role check and the row records would stay the same.

## Known limitations and corrections
- Correction to step 11: that step lists 23 tools, not 22, and its note that "step 12 adds idempotency keys" is not true. Step 12 makes the IMPORT idempotent; `submit_draft` still has the small crash window described in step 11 (a crash after the order is saved but before the draft is cleared). Closing it needs an idempotency key on `create_order`, which is not part of this step.
- Counts stay right under two consumers at once because each batch locks the import row first; PGlite is single-connection, so that lock is not exercised by a concurrency test here.
- If an import gets stuck `running` because the dead-letter consumer cannot reach Neon either, it stays `running`; start a new import for those rows.

## Not verified here
Real Cloudflare Queues delivery, retry and dead-letter behavior, Neon, Hyperdrive, and how Claude and ChatGPT behave. Tests used a fake queue, a stand-in database for the Worker tests and PGlite for the SQL.

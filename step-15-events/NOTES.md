Live /mcp URL: https://learn-mcp-step-15.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 15 notes: Events

## What changed
- Table `events` (migration `0013_events.sql`): append only, forced RLS. An event is written **in the same transaction** as the order (an outbox), by `create_order` and `submit_draft`. Bulk imports (step 12) do not emit events: they load history, and one webhook per imported row would flood subscribers.
- Two events: `order.created` and `sales.threshold_reached` (once per month and threshold; the threshold is the company's existing `sales_threshold` setting, `0` = off).
- Events extension (`io.modelcontextprotocol/events`, beta): `events/list`, `events/poll`, `events/subscribe` (webhook, Standard Webhooks signing, endpoint verification), `events/unsubscribe`. Registered by hand like Tasks in step 14. Push (`events/stream`) is **not** implemented: a stateless Worker is the wrong place for a long-lived stream, and no event lists `push` in its `delivery`.
- Fallback tool `list_recent_events` for clients that cannot subscribe (Claude today): the same events, asked for with a tool.
- Delivery: queue `stockroom-events` (dead-letter queue `stockroom-events-dlq`), consumed by this Worker's `queue()`. Webhook subscriptions live in the user's `UserState` object; the "which threshold was already sent" fact lives in the database as the event id, not in an object, because it belongs to the company, not to one user.

## Setup
1. Neon branch `step-15` from `step-14`, run the migrations (including `0013`).
2. `npx wrangler queues create stockroom-events` and `npx wrangler queues create stockroom-events-dlq` (the step 12 queues are still needed).
3. `npm test`, then `npm run deploy`.

## Try it
- Claude (no Events support yet): "Set our sales threshold to 1000, create an order, then show me the recent events" (`update_company_settings`, `create_order`, `list_recent_events`). When a `sales.threshold_reached` event appears, ask for the monthly report (`generate_sales_report`, step 14).
- ChatGPT (webhooks): the client supplies the callback URL and secret; check it in the client's UI if it exposes one.
- Any client: MCP Inspector or curl with JSON-RPC. `events/subscribe` needs an https endpoint that echoes `{"challenge": ...}` for the first POST (a free webhook tester that can reply works). Poll example: `{"method":"events/poll","params":{"name":"order.created","cursor":null}}`, then call again with the returned `cursor`.

## Wire details to know
- Headers `Mcp-Method` and `Mcp-Name` (the event name) accompany each call. Errors: unknown event `-32023`, too many subscriptions `-32025`, unsupported delivery mode `-32026`, endpoint failed verification `-32027`. These codes follow the draft and may change.
- Webhook signature: `webhook-signature: v1,<base64 HMAC-SHA256>` over `<webhook-id>.<webhook-timestamp>.<body>` with the key from the client's `whsec_` secret. `webhook-id` is the event id: drop a second copy.
- Cursors are opaque. Subscriptions last at most 24 h unless refreshed; refreshing the same subscription does not verify again.

## Known limits
- Beta extension: the wire format follows the draft spec. No client was available to test it end to end here.
- No replay on subscribe: resuming from an older cursor returns `truncated: true`; catch up with `events/poll` or `list_recent_events`.
- The events table is not pruned (add a scheduled clean-up before a real launch).
- The cursor comes from a database-wide counter, so its gaps are not meaningful but also not hidden by anything but opacity; a per-company counter would be tighter.
- The dead-letter queue has no consumer: messages sit there to be looked at.
- Not verified here: real Cloudflare Queues, Durable Objects, Neon, or real Claude/ChatGPT clients. Tests use the Workers runtime, a stub database, a fake receiver and PGlite.

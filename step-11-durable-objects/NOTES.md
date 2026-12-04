Live /mcp URL: https://learn-mcp-step-11.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 11 notes: per-user state with Durable Objects

## What changed
- New `UserState` Durable Object (SQLite-backed, migration `v1`), bound as `USER_STATE`. One object per user, named `org:<orgId>:user:<userId>` from the verified token.
- Four new tools (23 in total): `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`. A draft order is built over several messages, then submitted as one order.
- Every write tool now checks a per-user rate limit first (20 write calls a minute, `WRITE_LIMIT_PER_MINUTE`).
- No new Neon migration. Use Neon branch `step-11` (copy of `step-10`).

## How it works
- **Strong consistency.** A Durable Object runs one request at a time per object, and methods read and write without `await` in between, so two calls at once cannot lose an update (tested with 30 parallel calls: exactly 20 pass).
- **Sliding-window limit.** Timestamps of accepted writes are kept for 60 s. Refused calls are not counted. If the object cannot be reached, the write is refused (fails closed).
- **Submit claim.** `submit_draft` takes a claim (token, 60 s expiry), saves the order in Neon, and only then clears the draft. A failed save releases the claim and keeps the draft. Two submits at once save one order.
- **Alarm.** Drafts untouched for 24 hours are deleted; old rate entries are trimmed. An object with nothing stored has no timer.
- **Idle eviction.** The object leaves memory when idle but its storage stays, so a draft survives (tested with `evictDurableObject`).

## Known limitation
If the Worker crashes after Neon commits but before the draft is cleared, the claim expires after 60 s and a retry could save the order twice (`create_order` is not idempotent). This stays open: step 12 makes its bulk import idempotent, but not this path.

## Deploy and try
1. In Neon, create branch `step-11` from `step-10`; put its connection string in `.dev.vars` and the Hyperdrive config as in step 10.
2. `npm install`, `npm test`, `npm run typecheck`, `npm run deploy`.
3. In Claude and ChatGPT, connect `/mcp`, then try:
   - "Start a draft order for customer 1 with 2 of product 1."
   - (new message) "Add 3 more of product 1 and 1 of product 2, then show me the draft."
   - "Remove product 2, then submit the draft."
   - To see the limit: "Add one of product 1 to my draft 25 times, one call each."
4. Dashboard: Workers & Pages, learn-mcp-step-11, Durable Objects to see the objects.
5. Save `claude.png` and `chatgpt.png` here, tag `step-11-done` in GitHub Desktop.

## Not verified here
Real Durable Objects in production, Neon, Hyperdrive, and how Claude and ChatGPT behave. Tests ran in the local Workers runtime with a stand-in database.

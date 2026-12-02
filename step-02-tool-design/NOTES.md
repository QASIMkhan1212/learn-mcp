Live /mcp URL: https://learn-mcp-step-02.<YOUR-SUBDOMAIN>.workers.dev/mcp  (replace after `npm run deploy`)

# Step 02 notes: designing good tools (account notes)

Stockroom's sales reps save short account notes. The server now has four notes tools backed by Workers KV, built on the Step 01 server (same stateless `createMcpHandler`).

## Tools

| Tool | Does | Annotations |
| --- | --- | --- |
| `list_notes` (`limit` 1 to 50, `cursor`) | Summaries (id, title, kind), paged | read-only |
| `get_note` (`id`) | Full text of one note | read-only |
| `create_note` (`title`, `body`, `kind`) | Saves a new note, returns its id | not read-only, not destructive |
| `delete_note` (`id`) | Permanently deletes one note | destructive |

`kind` is an enum: `call`, `meeting`, `follow_up`, `general` (default). Ids look like `note_a1b2c3d4`. Every tool returns structured content plus a short text line. Errors are `isError` results that say what to do next (for example "Call list_notes to see the ids that exist").

## Why KV and not memory

Cloudflare may run many copies of the Worker and can stop one at any time, so a variable in memory would vanish or differ between requests. KV is shared by all copies. It is eventually consistent (a change can take up to a minute to appear in other regions), which is fine for notes. A test creates a note on one connection and reads it on another.

## Files

- `src/server.ts`: the four tools. `src/notes.ts`: the KV storage helpers (key `note:<id>`, title and kind in KV metadata so listing is cheap).
- `src/bad-design.ts` and `DESIGN-COMPARISON.md`: the deliberately bad tool and why the good design wins. The bad tool is never registered.
- `wrangler.jsonc`: KV binding `NOTES` with no `id`, so `wrangler deploy` creates the namespace for you.

## Run, test, deploy

```bash
cd step-02-tool-design
npm install --legacy-peer-deps
npm run typecheck
npm test            # 10 tests
npm run dev         # http://localhost:8787/mcp (uses a local KV)
npx wrangler login
npm run deploy      # creates the NOTES namespace on first deploy and prints the URL
```

If your Wrangler version does not create the namespace by itself, run `npx wrangler kv namespace create NOTES` and paste the printed `id` into `kv_namespaces` in `wrangler.jsonc`.

## Five prompts to test tool selection in Claude

1. "Note down: called Ali at Karachi Foods, wants a price list on Friday." (expect `create_note`, kind call)
2. "What notes do I have?" (expect `list_notes`)
3. "Show me the Karachi Foods note." (expect `list_notes`, then `get_note`)
4. "Delete the Karachi Foods note." (expect it to find the id, and the host should ask before `delete_note`)
5. "Delete note_zzzzzzzz." (expect a clear error, nothing deleted)

Put a screenshot of the model choosing the right tool in this folder as `claude.png`. `chatgpt.png` is not possible on a free ChatGPT plan.

## Results so far

- `npx tsc`: no errors. `npx vitest run`: 10 tests passed.
- Not yet verified: deployed URL, Claude, ChatGPT (to be done by Qasim).

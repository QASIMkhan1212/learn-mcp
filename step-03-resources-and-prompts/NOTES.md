Live /mcp URL: https://learn-mcp-step-03.<YOUR-SUBDOMAIN>.workers.dev/mcp  (replace after `npm run deploy`)

# Step 03 notes: resources and prompts

The Step 02 notes server, now also offering each note as a **resource** and one **prompt**. The four notes tools stay, so the same data is reachable three ways.

## What was added

- **Resource template `note://{id}`**: `resources/list` shows up to 50 notes (title as the label); `resources/read` returns the note text. A missing or malformed id fails with a "not found" error.
- **Prompt `summarize_notes`** with an optional `kind` argument (`call`, `meeting`, `follow_up`, `general`). The README says "tag", but notes in this server have a `kind`, not tags, so `kind` is the matching filter. Its message tells the model to call `list_notes`, then `get_note`, and group the summary by customer.
- **List-changed notification**: `create_note` and `delete_note` call the handler's `notify.resourcesChanged()`. It only reaches clients holding an open `subscriptions/listen` stream on the same handler. A stateless Worker has no other way to push, which is fine here: a client that is not listening just calls `resources/list` again when it needs it. This path is not covered by a test, because the test client does not open a listen stream.

## Tool, resource or prompt?

| Feature | Kind | Why |
| --- | --- | --- |
| `list_notes`, `get_note` | Tool | The model decides when it needs notes while answering. |
| `create_note`, `delete_note` | Tool | Actions with side effects, so they carry annotations (delete is destructive). Resources are read-only. |
| `note://{id}` | Resource | A rep or manager chooses to attach one note to a chat. The model does not have to call anything. |
| `summarize_notes` | Prompt | A person picks one ready-made request. |

Possible moves: if a client cannot attach resources, `get_note` already covers the same data, so nothing is lost. `summarize_notes` is a candidate to become a skill in Step 10.

## Why prompts are rarely used today, and how skills differ

A prompt is a fixed message that a person must find and pick, usually in a slash menu, and many clients do not show prompts at all. Its behaviour depends on each client's UI. A skill served over MCP (Step 10) is different. The model itself chooses it when the task fits, it loads only when needed, and it is delivered as a `skill://` resource, which every client that reads resources can use. So a skill works the same across clients, while a prompt depends on whether the client has a prompt picker.

## Run, test, deploy

```bash
cd step-03-resources-and-prompts
npm install --legacy-peer-deps
npm run typecheck
npm test            # 15 tests
npm run dev
npx wrangler login
npm run deploy      # creates the NOTES KV namespace on first deploy
```

## Check resources and prompts

- **MCP Inspector** (works for every client gap): `npx @modelcontextprotocol/inspector`, Streamable HTTP, your `/mcp` URL. Open the Resources tab and read a `note://` resource. Open the Prompts tab and run `summarize_notes`.
- **claude.ai / Claude Desktop**: create two notes with the tools first ("note down: ..."). Then use the **+** menu in the chat to add from the connector (resources) or pick a prompt, if your version shows them.
- **ChatGPT**: not tested (free plan has no custom MCP). Record here how it behaves if you test later.

Save a screenshot as `claude.png` in this folder.

## Results so far

- `npx tsc`: no errors. `npx vitest run`: 15 tests passed.
- Not yet verified: deployed URL, Claude, ChatGPT, the Inspector (to be done by Qasim).

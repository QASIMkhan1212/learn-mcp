Live /mcp URL: https://learn-mcp-step-01.<YOUR-SUBDOMAIN>.workers.dev/mcp  (replace after `npm run deploy`)

# Step 01 notes: hello-world remote MCP server

A minimal remote MCP server for Stockroom, on Cloudflare Workers, over Streamable HTTP at `/mcp`, with no auth yet.

## What is in this folder

| File | Why it exists |
| --- | --- |
| `src/index.ts` | Worker entry. Creates `createMcpHandler` **once at module level**; `/` returns a hint, everything else goes to the handler. |
| `src/server.ts` | `createServer()` builds a **new** `McpServer` on every request and registers the tools. No state is kept between requests. |
| `wrangler.jsonc` | Worker `learn-mcp-step-01`, `compatibility_date` 2026-12-01, no `nodejs_compat` flag. |
| `tsconfig.json` | TypeScript 7 type-check only (`noEmit`), `moduleResolution: "bundler"`, `isolatedModules`. |
| `test/server.test.ts` | 8 tests in the Workers runtime through the official MCP client. |
| `.dev.vars.example` | Placeholder only. Step 01 needs no secrets. |

## Tools

- `greet` (`name`, required, 1 to 100 chars): returns `Hello, <name>! Welcome to Stockroom.`
- `get_time` (`timezone`, optional IANA name, default `UTC`): returns the current time. An unknown timezone returns a recoverable error that tells the model how to fix it.

Both are read-only (`readOnlyHint: true`) and return structured content plus a short text summary.

## Run, test, deploy

```bash
cd step-01-hello-world
npm install --legacy-peer-deps   # plain `npm install` works on most machines
npm run typecheck                # wrangler types && tsc
npm test                         # 8 tests should pass
npm run dev                      # http://localhost:8787/mcp
npx wrangler login               # once
npm run deploy                   # prints https://learn-mcp-step-01.<subdomain>.workers.dev
```

Inspect locally: `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, URL `http://localhost:8787/mcp`.

## Connect to Claude

Claude: Settings, Connectors, Add custom connector, paste the deployed `/mcp` URL. Then ask: "Greet Qasim" and "What time is it in Karachi?". Save a screenshot of the `greet` call as `claude.png` in this folder.

ChatGPT: not tested (the free plan has no custom MCP servers), so `chatgpt.png` is missing.

## Statelessness proof

The test "20 concurrent greet calls each return own name" fires 20 calls at once and checks each answer contains its own name. The handler is created once, but each request gets its own `McpServer`, so nothing leaks between requests.

## Results

- `npm run typecheck`: no errors.
- `npm test`: 1 file, 8 tests passed.
- Local `wrangler dev` smoke test with curl: `GET /` 200, `tools/list` returns `greet` and `get_time`.
- Not yet verified: the deployed URL, Claude and ChatGPT (to be done by Qasim).

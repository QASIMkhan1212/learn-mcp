Live /mcp URL: https://learn-mcp-step-09.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps (React widgets)

## What changed since step 08
- Three screens, built with React and bundled into **one** self-contained page: an **orders table** (`list_orders`), a **sales chart** (`get_sales_summary`) and a **new-order form** (`show_order_form`, a new read-only tool; sixteen tools in all).
- `widgets/src/*.tsx` are the screens; `scripts/build-widgets.ts` bundles them with esbuild (the bundler Wrangler already uses) into `src/widgets/generated.ts` (not committed). `npm run dev`, `test`, `typecheck` and `deploy` run `build:widgets` first.
- `src/widgets.ts` registers the `ui://stockroom/*.html` resources with `registerAppResource`; the three tools point at them with `registerAppTool` and `_meta.ui.resourceUri`. Only the standard `@modelcontextprotocol/ext-apps` APIs are used (no `window.openai`).
- The same page is served under three addresses, each stamped with the screen to show (`window.__WIDGET__`), so React and the SDK ship once (about 850 KB, roughly 200 KB gzipped) instead of three times.

## How a screen gets its data (the tenant story)
- The page holds no data and no company: it is byte-for-byte the same for every company (a test checks this). Data arrives as the tool's `structuredContent`.
- "Next page" calls `list_orders` again and "Create order" calls `create_order`, both through `app.callServerTool`. Both reach the same `/mcp` endpoint with the user's own token, so the company is re-resolved and membership re-checked on every call, exactly as if the model had called them. The widget cannot name a company or user.
- Widget text comes from React (escaped), never `dangerouslySetInnerHTML`, so a customer name like `<img onerror=...>` is shown as text.
- A text answer stays behind every screen, so clients that show no screens still work (book lesson 20.9). `show_order_form`'s text tells the model to ask for the details and call `create_order` instead.

## Findings
- **No `<form>` element.** The host's iframe sandbox lacks `allow-forms`; in a real browser a form submit is blocked before any of our code runs (found by testing in Chromium with a stand-in host). The form is a plain group with a button click handler.
- The success view replaces the form, and the button is disabled while the call runs, so a double click cannot create two orders (`create_order` is not idempotent).
- Colours, fonts and radii come from the host's CSS variables (`useHostStyles`), with fallbacks, so the screens follow light and dark mode.
- Bars always print their number too, so colour and length are never the only carrier of meaning.

## Prompts that should show each screen (try them in Claude, then ChatGPT)
- "Show me the latest orders" -> orders table.
- "How are we doing by month?" or "Which products sell best?" -> sales chart.
- "I want to enter an order" -> order form. (A complete order, such as "2 Rice 5kg for Ada Traders", should call `create_order` directly with no form.)

## Do this (needs your accounts)
1. Create the Neon branch `step-09` from `step-08` (and `step-09-dev`); point `DATABASE_URL`, the Hyperdrive config and the `.dev.vars` strings at it. Same migrations as step 08: nothing new to apply.
2. `npm install`, `npm test`, `npm run deploy` (builds the widgets first).
3. Add the connector in Claude (and ChatGPT Plugins), ask the prompts above, and save `claude.png` and `chatgpt.png` showing a widget in each.
4. Portability checklist for both clients: renders; follows light/dark; "Next page" works; the form creates an order (check with `get_order`); an error (for example, disconnect the database) shows a message, not a blank box; a client with no screens still gets the text.

## Not verified here (be honest in your defence)
- Real clients were not run: I rendered the three screens in Chromium against a stand-in host that speaks the MCP Apps messages, which proves the page, the messages and the tool calls, but not how Claude or ChatGPT draw the frame, size it or treat caching.
- Whether the host caches `ui://` pages after you redeploy (quit and reopen the app if you see an old screen).
- Whether ChatGPT shows MCP Apps for custom servers on your plan: check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix). Note anything that differs. `chatgpt.png` needs a plan that supports custom MCP servers.
- Neon, Hyperdrive, Workers AI and deploy, as in step 08.

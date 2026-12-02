import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once at module level. The factory runs on every request and builds a
// fresh McpServer, so nothing about a request is kept in module scope. Only the
// KV binding is shared, and that is Cloudflare's storage, not our memory.
const mcpHandler = createMcpHandler(
  // The notifier only reaches clients that hold an open subscriptions/listen
  // stream on this same handler. A stateless Worker has no other way to push,
  // so clients that are not listening simply re-read resources/list.
  () => createServer(env.NOTES, () => mcpHandler.notify.resourcesChanged()),
  { route: "/mcp" },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") {
      return new Response("learn-mcp step 03: MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

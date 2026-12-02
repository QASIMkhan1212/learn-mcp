import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once at module level. The factory runs on every request and builds a
// fresh McpServer, so nothing about a request is kept in module scope. Only the
// KV binding is shared, and that is Cloudflare's storage, not our memory.
const mcpHandler = createMcpHandler(() => createServer(env.NOTES), { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") {
      return new Response("learn-mcp step 02: MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. For every request the handler calls
// createServer() to build a fresh McpServer, answers that one request and
// discards the server. The MCP spec (2026-07-28) has no sessions, so any copy
// of this Worker can answer any request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    // A friendly answer for someone who opens the Worker's address in a browser.
    if (pathname === "/") {
      return new Response("learn-mcp step 01: MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

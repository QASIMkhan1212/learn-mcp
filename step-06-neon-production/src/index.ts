import { requireMcpAuth } from "@better-auth/mcp";
import { env as workerEnv } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth";
import { resolveIdentity, type Identity } from "./identity";
import { isPagePath, renderPage } from "./pages";
import { hyperdriveConnect } from "./db";
import { createServer } from "./server";

// Created once at module level, as the bootcamp requires. It holds no caller
// data: the factory runs on every request and builds a fresh McpServer for the
// identity we pass in below. (We do not wire resource-list-changed notifications
// here: the bus is shared by every caller of this handler, so one company's
// change must never be announced to another.)
const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const identity = authInfo?.extra?.identity as Identity | undefined;
    if (!identity) throw new Error("No verified identity for this request");
    return createServer(workerEnv.DB, hyperdriveConnect(workerEnv.HYPERDRIVE), identity);
  },
  { route: "/mcp" },
);

/** A JSON-RPC style error body, so an MCP client shows a readable message. */
function jsonError(status: number, message: string, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/") {
      return new Response("learn-mcp step 06: MCP endpoint is at /mcp (sign-in required)\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // Sign-in, company-choice and consent pages.
    if (isPagePath(pathname)) return renderPage(pathname);

    const auth = createAuth(env, url.origin);

    // Better Auth: its API under /api/auth, and the OAuth discovery documents
    // (/.well-known/...) that MCP clients read to find our sign-in.
    if (pathname.startsWith("/api/auth") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    if (pathname === "/mcp") {
      // 1. Check the access token: signature, issuer, expiry, and that it was
      //    issued for THIS server (audience). No token: 401 + discovery pointer.
      const protectedHandler = requireMcpAuth(
        auth,
        async (req, claims) => {
          // 2. Resolve who is calling. The company comes from the token; the role
          //    is read from the database now.
          const requestId = crypto.randomUUID();
          const who = await resolveIdentity(env.DB, claims, requestId);
          if (!who.ok) {
            return who.reason === "not_a_member"
              ? jsonError(403, "You are no longer a member of the company you connected with. Reconnect and choose a company.")
              : jsonError(401, "This token has no company. Disconnect and connect the server again.");
          }
          // 3. Hand the verified identity to the MCP handler. It is passed through
          //    as-is: the handler never reads identity from headers or tool input.
          return mcpHandler.fetch(req, {
            authInfo: {
              token: "verified-by-requireMcpAuth",
              clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
              scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
              extra: { identity: who.identity },
            },
          });
        },
        { resource: `${url.origin}/mcp` },
      );
      return protectedHandler(request);
    }

    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

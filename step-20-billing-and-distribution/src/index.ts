import { requireMcpAuth } from "@better-auth/mcp";
import { env as workerEnv } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth";
import { embedderFor } from "./embed";
import { resolveIdentity } from "./identity";
import { createRouter, TenantConfigError } from "./router";
import type { TenantContext } from "./tenant";
import { isPagePath, renderPage } from "./pages";
import { createServer } from "./server";
import { handleWebhookRequest, priceMap } from "./stripe-webhook";
import { isBillingPage, renderBillingPage } from "./billing-pages";
import { backgroundAllowed, isTestKey, stripeApi } from "./billing";
import { hyperdriveConnect } from "./db";
import { consumeImports } from "./import-consumer";
import { consumeEvents } from "./event-consumer";
import { scopeChallenge } from "./permissions";
import { queueRole, releaseOf } from "./environments";

// A Durable Object class must be exported from the Worker's main file to be bound.
export { UserState } from "./user-state";
export { CompanyUsage } from "./company-usage";
export { SalesReportWorkflow } from "./report-workflow";

// Created once at module level, as the bootcamp requires. It holds no caller
// data: the factory runs on every request and builds a fresh McpServer for the
// identity we pass in below. (We do not wire resource-list-changed notifications
// here: the bus is shared by every caller of this handler, so one company's
// change must never be announced to another.)
/** Reads the two thresholds from the Worker's vars; anything that is not a number between 0 and 1 falls back to the starting value. */
function thresholdsFrom(e: { SEARCH_THRESHOLD?: string; PRODUCT_THRESHOLD?: string }) {
  const read = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return value !== undefined && Number.isFinite(n) && n > 0 && n < 1 ? n : fallback;
  };
  return { policy: read(e.SEARCH_THRESHOLD, 0.5), product: read(e.PRODUCT_THRESHOLD, 0.45) };
}

/** The per-user write limit per minute from the Worker's vars; anything that is not a whole number from 1 to 1000 falls back to 20. */
function writeLimitFrom(e: { WRITE_LIMIT_PER_MINUTE?: string }): number {
  const n = Number(e.WRITE_LIMIT_PER_MINUTE);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 20;
}

/** The secret that seals confirmation state. A missing or short one fails closed: no request is served without it. */
function requestStateSecretFrom(e: { REQUEST_STATE_SECRET?: string }): string {
  const secret = e.REQUEST_STATE_SECRET;
  if (!secret || new TextEncoder().encode(secret).length < 32) throw new Error("REQUEST_STATE_SECRET is not set (at least 32 bytes). Set it with `wrangler secret put REQUEST_STATE_SECRET`.");
  return secret;
}

/** Costly reads (searches that call the embedding model) allowed per user per minute; anything that is not a whole number from 1 to 1000 falls back to 30. */
function readLimitFrom(e: { READ_LIMIT_PER_MINUTE?: string }): number {
  const n = Number(e.READ_LIMIT_PER_MINUTE);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 30;
}

/** Plans and billing for one request: the shared database, the company's usage object, and Stripe (test key only, or none). */
function billingFor(e: Env) {
  return {
    connect: hyperdriveConnect(e.HYPERDRIVE),
    usage: e.COMPANY_USAGE,
    stripe: isTestKey(e.STRIPE_SECRET_KEY) ? stripeApi(e.STRIPE_SECRET_KEY) : null,
    prices: { ...(e.STRIPE_PRICE_PRO ? { pro: e.STRIPE_PRICE_PRO } : {}), ...(e.STRIPE_PRICE_TEAM ? { team: e.STRIPE_PRICE_TEAM } : {}) },
  };
}

const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const ctx = authInfo?.extra?.tenant as TenantContext | undefined;
    const origin = authInfo?.extra?.origin as string | undefined;
    if (!ctx || !origin) throw new Error("No verified tenant for this request");
    return createServer({ db: workerEnv.DB, kv: workerEnv.CONFIG, connectFor: createRouter(workerEnv).connectFor, origin, embed: embedderFor(workerEnv), thresholds: thresholdsFrom(workerEnv), userState: workerEnv.USER_STATE, writeLimitPerMinute: writeLimitFrom(workerEnv), importQueue: workerEnv.IMPORT_QUEUE, salesReport: workerEnv.SALES_REPORT, eventQueue: workerEnv.EVENT_QUEUE, sender: { fetch: (input, init) => fetch(input, init), now: () => Date.now() }, requestStateSecret: requestStateSecretFrom(workerEnv), billing: billingFor(workerEnv), readLimitPerMinute: readLimitFrom(workerEnv), release: releaseOf(workerEnv) }, ctx);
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
      return new Response("learn-mcp step 20: MCP endpoint is at /mcp (sign-in required)\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // Health check for deploy smoke tests and uptime monitors. It says which environment and release answered and
    // nothing else: no company, no configuration, no secret.
    if (pathname === "/healthz") {
      const release = releaseOf(env);
      return Response.json({ ok: true, ...release }, { headers: { "cache-control": "no-store" } });
    }

    // Stripe calls this; the signature is the only proof of who is calling (see stripe-webhook.ts).
    if (pathname === "/stripe/webhook") return handleWebhookRequest(request, env);
    if (isBillingPage(pathname)) return renderBillingPage(pathname);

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
          // 3. Work out the company's tier (shared or its own database). It fails
          //    closed: a company whose database cannot be found gets an error, never
          //    the shared database.
          let tenant: TenantContext;
          try {
            tenant = await createRouter(env).resolve(who.identity);
          } catch (error) {
            console.error(JSON.stringify({ event: "tenant_resolve_failed", requestId, orgId: who.identity.orgId, kind: error instanceof Error ? error.name : "unknown" }));
            return jsonError(503, error instanceof TenantConfigError ? error.message : "The server could not look up your company. Please try again in a moment.");
          }
          // 3b. The token's scopes can only narrow what the role allows: a call the scopes do not cover is a 403
          //     with the challenge that tells a client which scope to ask for.
          const tokenScopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
          const insufficient = await scopeChallenge(req, tokenScopes);
          if (insufficient) return insufficient;
          // 4. Hand the verified tenant context to the MCP handler. It is passed through
          //    as-is: the handler never reads it from headers or tool input.
          return mcpHandler.fetch(req, {
            authInfo: {
              token: "verified-by-requireMcpAuth",
              clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
              scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
              extra: { tenant, origin: url.origin },
            },
          });
        },
        { resource: `${url.origin}/mcp` },
      );
      return protectedHandler(request);
    }

    return new Response("Not found\n", { status: 404 });
  },

  // Queue messages arrive here: the order-imports queue and its dead-letter queue (step 12), and the events queue (step 15).
  async queue(batch, env): Promise<void> {
    if (queueRole(batch.queue) === "events") {
      await consumeEvents(batch, { db: env.DB, router: createRouter(env), userState: env.USER_STATE, sender: { fetch: (input, init) => fetch(input, init), now: () => Date.now() } });
      return;
    }
    await consumeImports(batch, { db: env.DB, router: createRouter(env), today: () => new Date().toISOString().slice(0, 10), entitled: (orgId) => backgroundAllowed(hyperdriveConnect(env.HYPERDRIVE), orgId) });
  },
} satisfies ExportedHandler<Env>;

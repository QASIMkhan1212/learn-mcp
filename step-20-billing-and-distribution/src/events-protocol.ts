// The MCP Events extension (io.modelcontextprotocol/events, step 15; a beta extension).
//
// A client learns what events exist (events/list), then hears about them in one of three ways:
//   poll    events/poll        the client asks "anything new since my cursor?"        (implemented)
//   webhook events/subscribe   the server POSTs each event to the client's https URL  (implemented)
//   push    events/stream      a long-lived stream of notifications                   (not implemented here)
// Claude does not support the extension yet and ChatGPT supports webhooks only, so poll and webhook cover
// today's clients, and list_recent_events (a plain tool, in server.ts) covers everyone else. Push needs a
// connection that stays open, which a stateless Worker is the wrong place for; the catalog says so
// honestly: no event lists "push" in its `delivery`.
//
// The SDK has no runtime for Events, so the methods are registered by hand, like Tasks in step 14.
// Everything here acts for the VERIFIED person (deps.userId, deps.orgId). No request names a company or a
// person, a subscription is stored in that person's own object, and the id handed back is derived from
// who they are, so it is a routing handle and not a key to anything.
import type { McpServer } from "@modelcontextprotocol/server";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BadCursor, decodeCursor, EVENT_CATALOG, EVENTS_EXTENSION_ID, headCursor, isEventName, pollEvents } from "./events";
import type { Sql } from "./db";
import type { Subscription } from "./user-state";
import { MAX_SUBSCRIPTIONS } from "./user-state";
import { checkCallbackUrl, secretKey, subscriptionId, verifyEndpoint, type Sender } from "./webhook";

// Codes the Events extension reserves (provisional until the specification settles).
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const CALLBACK_ENDPOINT_ERROR = -32027;

export const DEFAULT_TTL_MS = 60 * 60 * 1000;
export const MIN_TTL_MS = 60 * 1000;
/** No subscription lasts longer than a day: a client that still wants it refreshes it, and a forgotten one ends by itself. */
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const NEXT_POLL_MS = 5000;

const fail = (code: number, message: string, data?: Record<string, unknown>) => new ProtocolError(code as ProtocolErrorCode, message, data);
const invalid = (message: string) => fail(ProtocolErrorCode.InvalidParams, message);

export interface EventsDeps {
  orgId: string;
  userId: string;
  /** Reads happen in a read-only transaction for the verified company. */
  read: <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>;
  /** The caller's own Durable Object (the same one that holds their drafts). */
  state: {
    putSubscription(sub: Omit<Subscription, "lastDeliveryAt" | "lastError">): Promise<Subscription>;
    getSubscription(id: string): Promise<Subscription | null>;
    removeSubscription(id: string): Promise<boolean>;
    countSubscriptions(): Promise<number>;
  };
  sender: Sender;
}

const Delivery = z.object({ mode: z.string().optional(), url: z.string().optional(), secret: z.string().optional() });
const Common = { name: z.string().optional(), arguments: z.record(z.string(), z.unknown()).optional() };

/** Looks the event up and checks the arguments. The only argument shape today is none. */
function eventAndArguments(name: string | undefined, args: Record<string, unknown> | undefined) {
  if (!name) throw invalid("name is required");
  if (!isEventName(name)) throw fail(NOT_FOUND, `Unknown event "${name}". Ask events/list for the names.`, { kind: "event" });
  if (args && Object.keys(args).length > 0) throw invalid(`${name} takes no arguments, so arguments must be empty or left out.`);
  return name;
}

export function attachEvents(mcp: McpServer, deps: EventsDeps): void {
  const server = mcp.server;
  server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }) }, async () => ({
    resultType: "complete" as const,
    events: EVENT_CATALOG.map((e) => ({ ...e, delivery: [...e.delivery] })),
  }));

  server.setRequestHandler(
    "events/poll",
    { params: z.object({ ...Common, cursor: z.string().nullable().optional(), maxAgeMs: z.number().int().min(1000).max(30 * 24 * 3600 * 1000).optional(), maxEvents: z.number().int().min(1).max(100).optional() }) },
    async (params) => {
      const name = eventAndArguments(params.name, params.arguments);
      try {
        const result = await deps.read((sql) => pollEvents(sql, { name, cursor: params.cursor ?? null, maxAgeMs: params.maxAgeMs ?? DEFAULT_MAX_AGE_MS, maxEvents: params.maxEvents ?? 50 }));
        return { resultType: "complete" as const, ...result, nextPollMs: NEXT_POLL_MS };
      } catch (error) {
        if (error instanceof BadCursor) throw invalid(error.message);
        throw error;
      }
    },
  );

  server.setRequestHandler(
    "events/subscribe",
    { params: z.object({ ...Common, delivery: Delivery.optional(), cursor: z.string().nullable().optional(), maxAgeMs: z.number().optional(), ttlMs: z.number().int().nullable().optional() }) },
    async (params) => {
      const name = eventAndArguments(params.name, params.arguments);
      const delivery = params.delivery;
      if (!delivery || delivery.mode !== "webhook") throw fail(-32026, 'Only webhook delivery is supported by events/subscribe. Use events/poll to poll.', { feature: "deliveryMode", value: delivery?.mode ?? null });
      const url = checkCallbackUrl(delivery.url ?? "");
      if (!url.ok) throw invalid(url.reason);
      if (!delivery.secret || secretKey(delivery.secret) === null) throw invalid("delivery.secret must be whsec_ followed by base64 that decodes to 24 to 64 bytes.");
      if (params.cursor != null && decodeCursor(params.cursor) === null) throw invalid("That cursor was not issued by this server.");

      const id = await subscriptionId({ orgId: deps.orgId, userId: deps.userId, url: url.url.toString(), name, args: params.arguments ?? {} });
      const existing = await deps.state.getSubscription(id);
      if (!existing) {
        if ((await deps.state.countSubscriptions()) >= MAX_SUBSCRIPTIONS) throw fail(RESOURCE_EXHAUSTED, `You can hold at most ${MAX_SUBSCRIPTIONS} subscriptions. Unsubscribe from one first.`, { limit: "subscriptions", max: MAX_SUBSCRIPTIONS });
      }
      // A new subscription, or a new secret, must prove the endpoint wants these messages before anything is sent to it.
      if (!existing || existing.secret !== delivery.secret) {
        const check = await verifyEndpoint(deps.sender, url.url.toString(), delivery.secret, id);
        if (!check.ok) throw fail(CALLBACK_ENDPOINT_ERROR, "The callback URL did not pass verification, so nothing was subscribed.", { reason: check.reason });
      }
      const ttl = params.ttlMs === undefined ? DEFAULT_TTL_MS : params.ttlMs === null ? MAX_TTL_MS : Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, params.ttlMs));
      const refreshBefore = Date.now() + ttl;
      const saved = await deps.state.putSubscription({ id, name, url: url.url.toString(), secret: delivery.secret, refreshBefore });
      const head = await deps.read((sql) => headCursor(sql));
      // Delivery starts from now. Replaying older events is not offered here: a client that asks to resume from an
      // older cursor is told some events were skipped, and can read them with events/poll or list_recent_events.
      const truncated = params.cursor != null && BigInt(decodeCursor(params.cursor) as string) < BigInt(decodeCursor(head) as string);
      return {
        resultType: "complete" as const,
        id,
        refreshBefore: new Date(saved.refreshBefore).toISOString(),
        cursor: head,
        truncated,
        deliveryStatus: { active: true, lastDeliveryAt: saved.lastDeliveryAt ? new Date(saved.lastDeliveryAt).toISOString() : null, lastError: saved.lastError },
      };
    },
  );

  server.setRequestHandler("events/unsubscribe", { params: z.object({ ...Common, delivery: z.object({ url: z.string().optional() }).optional() }) }, async (params) => {
    const name = eventAndArguments(params.name, params.arguments);
    const url = checkCallbackUrl(params.delivery?.url ?? "");
    if (!url.ok) throw invalid(url.reason);
    // The id is derived from the verified caller, so a caller can only ever remove their own subscription. Repeating it is fine.
    await deps.state.removeSubscription(await subscriptionId({ orgId: deps.orgId, userId: deps.userId, url: url.url.toString(), name, args: params.arguments ?? {} }));
    return { resultType: "complete" as const };
  });

  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: { listChanged: false } } });
}

// The tenant module: who is this request for, and the helpers every later step uses to
// name things per company. The company comes ONLY from the verified token (see
// identity.ts); nothing here reads it from tool input.
import { z } from "zod";
import type { Identity } from "./identity";
import type { Tier } from "./tiers";

/** Resolved once per request, then passed to every tool. */
export interface TenantContext extends Identity {
  tier: Tier;
  /** The Hyperdrive binding of this company's own database (enterprise tier only). */
  dbBinding: string | null;
}

// Names are built from ids we issued and from fixed words, so a strict pattern costs nothing.
// Forbidding ":" inside a part means two different part lists can never build the same key.
const PART = /^[A-Za-z0-9_.-]{1,128}$/;

function part(value: string, label: string): string {
  if (!PART.test(value)) throw new Error(`Bad ${label} for a tenant name`);
  return value;
}

/** A KV (or cache, or log field) name that starts with the company: org:<orgId>:<part>:<part>. */
export function tenantKey(ctx: Pick<Identity, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part");
  return ["org", part(ctx.orgId, "company id"), ...parts.map((p) => part(p, "key part"))].join(":");
}

/**
 * A Durable Object name (step 11 on). Per-user state (drafts, rate limits):
 * org:<orgId>:user:<userId>. Company-wide state: org:<orgId>. Always built from the
 * verified ids, never from tool input.
 */
export function tenantObjectName(ctx: Pick<Identity, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const org = `org:${part(ctx.orgId, "company id")}`;
  return scope === "company" ? org : `${org}:user:${part(ctx.userId, "user id")}`;
}

/**
 * Carried by every queue message, Workflow run, task and event (steps 12 to 16). The handler
 * calls parseEnvelope on what it received and re-checks membership before touching data.
 */
export const TenantEnvelope = z.object({
  orgId: z.string().regex(PART),
  userId: z.string().regex(PART),
  requestId: z.string().min(1).max(128),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelope>;

export const envelopeOf = (ctx: Pick<Identity, "orgId" | "userId" | "requestId">): TenantEnvelope => ({
  orgId: ctx.orgId,
  userId: ctx.userId,
  requestId: ctx.requestId,
});

/** Refuses anything that is not a complete envelope (a message with no company must not be handled). */
export function parseEnvelope(input: unknown): TenantEnvelope {
  const parsed = TenantEnvelope.safeParse(input);
  if (!parsed.success) throw new Error("Message has no valid tenant envelope");
  return parsed.data;
}

import type { JWTPayload } from "jose";

/**
 * Who is calling, resolved once per /mcp request.
 *
 * - userId and orgId come from the VERIFIED access token (never from tool input).
 * - role is read from the database on every request, so removing or demoting a
 *   person takes effect on their very next call, even if their token is still valid.
 */
export interface Identity {
  userId: string;
  orgId: string;
  role: string;
  requestId: string;
}

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; reason: "bad_token" | "not_a_member" };

export async function resolveIdentity(db: D1Database, claims: JWTPayload, requestId: string): Promise<IdentityResult> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) {
    return { ok: false, reason: "bad_token" };
  }
  const row = await db
    .prepare('SELECT role FROM member WHERE "organizationId" = ?1 AND "userId" = ?2')
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return { ok: false, reason: "not_a_member" };
  return { ok: true, identity: { userId, orgId, role: row.role, requestId } };
}

/** Better Auth stores one or more comma-separated roles, such as "admin" or "member". */
export function isAdmin(identity: Identity): boolean {
  return identity.role.split(",").some((r) => r.trim() === "admin" || r.trim() === "owner");
}

/** The KV key prefix for one user's notes inside one company. */
export function notesPrefix(identity: Pick<Identity, "orgId" | "userId">): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
}

/**
 * The person's CURRENT role in the company, read from the database now, or null when they are no
 * longer a member. Background work calls this right before it writes, instead of trusting the
 * role the person had when the work was queued.
 */
export async function currentRole(db: D1Database, orgId: string, userId: string): Promise<string | null> {
  const row = await db.prepare('SELECT role FROM member WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgId, userId).first<{ role: string }>();
  return row ? row.role : null;
}

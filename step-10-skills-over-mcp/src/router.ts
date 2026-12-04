// The tenant router: the ONE place that turns a company into a database connection.
// Tools call forTenant(router.connectFor(ctx), ...) and never learn which tier they use.
import { forTenant, hyperdriveConnect, type Connect } from "./db";
import type { Identity } from "./identity";
import { tenantKey, type TenantContext } from "./tenant";
import { isDedicatedBinding, type Tier } from "./tiers";

/** The company's tier cannot be worked out. We fail closed rather than guess "shared". */
export class TenantConfigError extends Error {}

const TIER_CACHE_SECONDS = 60; // Workers KV's minimum

export interface Router {
  /** Looks up the company's tier (cached in KV) and returns the full tenant context. */
  resolve(identity: Identity): Promise<TenantContext>;
  /** The connection for this company: the shared database, or its own. */
  connectFor(ctx: TenantContext): Connect;
}

export function createRouter(env: Pick<Env, "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE" | "CONFIG">): Router {
  const shared = hyperdriveConnect(env.HYPERDRIVE);
  const dedicated: Record<string, Hyperdrive | undefined> = { HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE };

  return {
    async resolve(identity) {
      const cacheKey = tenantKey(identity, "tier");
      let entry = await env.CONFIG.get<{ tier: Tier; db_binding: string | null }>(cacheKey, "json");
      if (!entry) {
        // The registry lives in the shared database and is itself under row-level security:
        // a company can read only its own row. No row means the shared tier.
        const rows = await forTenant(shared, identity.orgId, (sql) => sql("SELECT tier, db_binding FROM tenants"), { readOnly: true });
        const row = rows[0];
        entry = row ? { tier: row.tier as Tier, db_binding: (row.db_binding as string | null) ?? null } : { tier: "shared", db_binding: null };
        await env.CONFIG.put(cacheKey, JSON.stringify(entry), { expirationTtl: TIER_CACHE_SECONDS });
      }
      if (entry.tier === "enterprise" && (!isDedicatedBinding(entry.db_binding) || !dedicated[entry.db_binding])) {
        throw new TenantConfigError("This company's dedicated database is not configured on this server.");
      }
      return { ...identity, tier: entry.tier, dbBinding: entry.tier === "enterprise" ? entry.db_binding : null };
    },

    connectFor(ctx) {
      if (ctx.tier === "shared") return shared;
      const binding = ctx.dbBinding && isDedicatedBinding(ctx.dbBinding) ? dedicated[ctx.dbBinding] : undefined;
      if (!binding) throw new TenantConfigError("This company's dedicated database is not configured on this server.");
      return hyperdriveConnect(binding);
    },
  };
}

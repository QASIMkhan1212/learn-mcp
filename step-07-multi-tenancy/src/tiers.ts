// Pure constants shared by the Worker and the owner scripts (no Worker types here).

export const TIERS = ["shared", "enterprise"] as const;
export type Tier = (typeof TIERS)[number];

/**
 * The Hyperdrive bindings a dedicated database may use. The name stored in the tenants
 * table is looked up here and nowhere else, so a bad or forged value can never select an
 * arbitrary binding. Each dedicated database needs its own Hyperdrive config, its own
 * entry in wrangler.jsonc and one name in this list.
 */
export const DEDICATED_BINDINGS = ["HYPERDRIVE_ENTERPRISE"] as const;
export type DedicatedBinding = (typeof DEDICATED_BINDINGS)[number];

export const isDedicatedBinding = (value: unknown): value is DedicatedBinding =>
  typeof value === "string" && (DEDICATED_BINDINGS as readonly string[]).includes(value);

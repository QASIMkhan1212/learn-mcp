// Environments (step 18). One codebase runs as `production` (the Worker's own name), `staging` (`--env staging`)
// and `development` (`wrangler dev`, the tests). Each has its OWN database, keys and Durable Objects (wrangler.jsonc),
// so nothing a company does in one can show up in another.

export const ENVIRONMENTS = ["development", "staging", "production"] as const;
export type EnvironmentName = (typeof ENVIRONMENTS)[number];

/** The environment from the Worker's `ENVIRONMENT` var. A missing or unknown value is `development`, the one with no real data. */
export function environmentOf(e: { ENVIRONMENT?: string }): EnvironmentName {
  return (ENVIRONMENTS as readonly string[]).includes(e.ENVIRONMENT ?? "") ? (e.ENVIRONMENT as EnvironmentName) : "development";
}

export interface Release {
  environment: EnvironmentName;
  /** Cloudflare's id of the deployed version (from the version_metadata binding), so a log line says which release ran. */
  version: string;
}

export function releaseOf(e: { ENVIRONMENT?: string; CF_VERSION_METADATA?: { id: string } }): Release {
  return { environment: environmentOf(e), version: e.CF_VERSION_METADATA?.id ?? "local" };
}

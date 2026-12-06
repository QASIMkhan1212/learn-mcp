// `wrangler types` generates the bindings from wrangler.jsonc (including HYPERDRIVE),
// but a secret has no entry there, so we declare it here. It is set with
// `wrangler secret put` (deployed) or .dev.vars (local). Both declarations are needed:
// `Env` is what the fetch handler receives, `Cloudflare.Env` is what `env` from
// "cloudflare:workers" uses.
// The Neon connection string is NOT a secret of the Worker any more: it lives inside
// the Hyperdrive configuration (the connector role's string).
interface Env {
  BETTER_AUTH_SECRET: string;
  /** Seals the confirmation state of destructive tools (step 16). At least 32 bytes. */
  REQUEST_STATE_SECRET: string;
  /** "test" selects the offline test embedder. Set only by the unit-test setup, never when deployed. */
  EMBEDDER?: string;
}
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    REQUEST_STATE_SECRET: string;
    EMBEDDER?: string;
  }
}

// Vite imports a file as a string with ?raw (used by the test-plan coverage test).
declare module "*?raw" {
  const text: string;
  export default text;
}

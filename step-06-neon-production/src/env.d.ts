// `wrangler types` generates the bindings from wrangler.jsonc (including HYPERDRIVE),
// but a secret has no entry there, so we declare it here. It is set with
// `wrangler secret put` (deployed) or .dev.vars (local). Both declarations are needed:
// `Env` is what the fetch handler receives, `Cloudflare.Env` is what `env` from
// "cloudflare:workers" uses.
// The Neon connection string is NOT a secret of the Worker any more: it lives inside
// the Hyperdrive configuration (the connector role's string).
interface Env {
  BETTER_AUTH_SECRET: string;
}
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}

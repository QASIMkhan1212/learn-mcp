// `wrangler types` generates the bindings from wrangler.jsonc, but a secret has
// no entry there, so we declare it here. It is set with `wrangler secret put`
// (deployed) or .dev.vars (local). Both declarations are needed: `Env` is what
// the fetch handler receives, `Cloudflare.Env` is what `env` from
// "cloudflare:workers" uses.
interface Env {
  BETTER_AUTH_SECRET: string;
  /** Neon connection string. Set with `wrangler secret put DATABASE_URL`. */
  DATABASE_URL: string;
}
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  /** Neon connection string. Set with `wrangler secret put DATABASE_URL`. */
  DATABASE_URL: string;
  }
}

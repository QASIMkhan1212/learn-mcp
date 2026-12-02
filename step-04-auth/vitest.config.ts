import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Password hashing and the OAuth flow take a few seconds in the Workers runtime.
  test: { testTimeout: 30000 },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // A throwaway secret for tests only. Real secrets are never committed.
      miniflare: { bindings: { BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123456" } },
    }),
  ],
});

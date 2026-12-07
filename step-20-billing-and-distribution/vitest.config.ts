import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two kinds of test:
//  - "workers": run inside the Workers runtime (auth, routing, the tools), with a
//    stand-in for Neon so no real database is needed.
//  - "sql": run on a real Postgres (PGlite, in-process) to prove the migrations
//    and every query do what they claim.
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            remoteBindings: false, // the AI binding is remote-only; tests use the offline embedder
            // Throwaway values for tests only. Real secrets are never committed.
            miniflare: {
              bindings: {
                BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123456",
                REQUEST_STATE_SECRET: "test-request-state-secret-0123456789abcdef",
                EMBEDDER: "test", // the offline test embedder: no network in tests
                ENVIRONMENT: "development", // the tests are not production
                STRIPE_SECRET_KEY: "sk_test_0123456789abcdefghijkl",
                STRIPE_WEBHOOK_SECRET: "whsec_test_0123456789abcdef",
                STRIPE_PRICE_PRO: "price_test_pro",
                STRIPE_PRICE_TEAM: "price_test_team",
              },
            },
          }),
        ],
        test: { name: "workers", include: ["test/workers/**/*.test.ts", "tests/tenancy/worker.test.ts", "tests/retrieval/worker.test.ts", "tests/widgets/worker.test.ts", "tests/skills/worker.test.ts", "tests/state/worker.test.ts", "tests/imports/worker.test.ts", "tests/reports/worker.test.ts", "tests/tasks/*.test.ts", "tests/events/events.test.ts", "tests/security/security.test.ts", "tests/evals/evals.test.ts", "tests/observability/observability.test.ts", "tests/environments/release.test.ts", "tests/dashboard/worker.test.ts", "tests/billing/worker.test.ts"], setupFiles: ["test/workers/setup.ts"], testTimeout: 30000 },
      },
      { test: { name: "sql", include: ["test/sql/**/*.test.ts", "tests/tenancy/data.test.ts", "tests/tenancy/helpers.test.ts", "tests/retrieval/retrieval.test.ts", "tests/skills/playbook.test.ts", "tests/imports/imports.test.ts", "tests/reports/reports.test.ts", "tests/events/events.sql.test.ts", "tests/security/repo.test.ts", "tests/environments/config.test.ts", "tests/dashboard/dashboard.test.ts", "tests/billing/billing.test.ts"], environment: "node", testTimeout: 120000, hookTimeout: 120000 } },
    ],
  },
});

// What a deployed release tells you about itself (Workers runtime), and that the cross-client test plan covers everything.
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ENVIRONMENTS, environmentOf, queueRole, releaseOf } from "../../src/environments";
import plan from "../../TEST-PLAN.md?raw";
import { connectAs, signUpAndConnect, ORIGIN, type Person } from "../../test/workers/helpers";

let ada: Person;
beforeAll(async () => {
  ada = await signUpAndConnect("ada-release@example.com", "Ada Release");
}, 60_000);
afterEach(() => vi.restoreAllMocks());

describe("/healthz", () => {
  it("says which environment and release answered, needs no sign-in, and shows nothing else", async () => {
    const response = await exports.default.fetch(new Request(`${ORIGIN}/healthz`));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["environment", "ok", "version"]);
    expect(body).toMatchObject({ ok: true, environment: "development", version: expect.any(String) });
  });
});

describe("environment and release", () => {
  it("accepts only the three known environments and treats anything else as development, the one with no real data", () => {
    expect([...ENVIRONMENTS]).toEqual(["development", "staging", "production"]);
    expect(environmentOf({ ENVIRONMENT: "staging" })).toBe("staging");
    expect(environmentOf({ ENVIRONMENT: "prod" })).toBe("development");
    expect(environmentOf({})).toBe("development");
    expect(releaseOf({ ENVIRONMENT: "production", CF_VERSION_METADATA: { id: "abc" } })).toEqual({ environment: "production", version: "abc" });
    expect(releaseOf({}).version).toBe("local");
  });

  it("puts the environment and release on every audit line, so a release can be watched", async () => {
    const lines: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      try {
        lines.push(JSON.parse(String(line)));
      } catch {
        // not JSON
      }
    });
    await (await connectAs(ada)).callTool({ name: "list_orders", arguments: {} });
    expect(lines.find((l) => l.event === "tool_call")).toMatchObject({ environment: env.ENVIRONMENT, version: expect.any(String) });
  });
});

describe("queue roles", () => {
  it("serves each environment's own queues by role: production plain names, staging with -staging", () => {
    for (const name of ["stockroom-events", "stockroom-events-staging"]) expect(queueRole(name)).toBe("events");
    for (const name of ["order-imports", "order-imports-staging"]) expect(queueRole(name)).toBe("import");
    for (const name of ["order-imports-dlq", "order-imports-staging-dlq"]) expect(queueRole(name)).toBe("import-dlq");
    for (const name of ["stockroom-events-dlq", "other", "order-imports-prod", ""]) expect(queueRole(name)).toBe("unknown");
  });
});

describe("the cross-client test plan", () => {
  it("has a row for every tool and every widget of the server", async () => {
    const tools = (await (await connectAs(ada)).listTools()).tools;
    for (const tool of tools) expect(plan, `TEST-PLAN.md has no row for ${tool.name}`).toContain(`\`${tool.name}\``);
    for (const screen of ["orders-table", "sales-chart", "order-form", "task-status"]) expect(plan, screen).toContain(screen);
    for (const client of ["claude.ai", "Claude Desktop", "ChatGPT"]) expect(plan).toContain(client);
  });
});

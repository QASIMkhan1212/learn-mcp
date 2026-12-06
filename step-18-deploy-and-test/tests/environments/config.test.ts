// Environments and the pipeline, checked on the files themselves (node project): staging and production must share
// no data store, queue, Workflow or key, and the release pipeline must be wired so that nothing reaches production
// without passing the tests, staging, the eval gate and a human approval.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gate, passRate } from "../../scripts/eval-tools-lib";

const root = join(__dirname, "..", "..");

/** JSON with comments: drops // and /* *​/ comments but leaves strings (which may contain "//") alone. */
function parseJsonc(text: string): any {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const config = parseJsonc(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
const production = config;
const staging = config.env.staging;

const queueNames = (c: any) => [...c.queues.producers.map((p: any) => p.queue), ...c.queues.consumers.flatMap((q: any) => [q.queue, q.dead_letter_queue].filter(Boolean))];
const overlap = (a: unknown[], b: unknown[]) => a.filter((x) => b.includes(x));

describe("environments", () => {
  it("names each environment and gives it its own Worker", () => {
    expect(production.vars.ENVIRONMENT).toBe("production");
    expect(staging.vars.ENVIRONMENT).toBe("staging");
    expect(staging.name).not.toBe(production.name);
    expect(config.env).not.toHaveProperty("production"); // production is the top level, so it cannot be deployed by mistake with --env
  });

  it("has the same shape in both: every binding and every setting", () => {
    for (const key of ["ai", "version_metadata", "kv_namespaces", "durable_objects", "migrations", "workflows", "d1_databases", "hyperdrive", "observability"]) {
      expect(staging, key).toHaveProperty(key);
      expect(production, key).toHaveProperty(key);
    }
    expect(Object.keys(staging.vars).sort()).toEqual(Object.keys(production.vars).sort());
    expect(staging.hyperdrive.map((h: any) => h.binding)).toEqual(production.hyperdrive.map((h: any) => h.binding));
    expect(staging.queues.producers.map((p: any) => p.binding)).toEqual(production.queues.producers.map((p: any) => p.binding));
    expect(staging.workflows[0].binding).toBe(production.workflows[0].binding);
    expect(staging.d1_databases[0].binding).toBe(production.d1_databases[0].binding);
    expect(staging.durable_objects).toEqual(production.durable_objects);
  });

  it("shares NO store with production: databases, Hyperdrive, queues, Workflow", () => {
    expect(staging.d1_databases[0].database_name).not.toBe(production.d1_databases[0].database_name);
    expect(overlap(staging.hyperdrive.map((h: any) => h.id), production.hyperdrive.map((h: any) => h.id))).toEqual([]);
    expect(overlap(queueNames(staging), queueNames(production))).toEqual([]);
    expect(staging.workflows[0].name).not.toBe(production.workflows[0].name);
    expect(new Set(staging.hyperdrive.map((h: any) => h.id)).size).toBe(staging.hyperdrive.length); // shared and enterprise databases differ
    // No fixed id for D1 or KV: Wrangler provisions one per Worker, so they cannot be pointed at the same store by a copy-paste.
    for (const c of [staging, production]) {
      expect(c.d1_databases[0].database_id).toBeUndefined();
      expect(c.kv_namespaces[0].id).toBeUndefined();
    }
  });

  it("puts no secret in any environment's vars", () => {
    for (const c of [staging, production]) for (const name of Object.keys(c.vars)) expect(name).not.toMatch(/SECRET|PASSWORD|TOKEN|KEY|CONNECTION/i);
  });

  it("keeps real-looking connection strings out of the config", () => {
    expect(readFileSync(join(root, "wrangler.jsonc"), "utf8")).not.toMatch(/postgres(ql)?:\/\/[^:\s]+:(?!stub|<password>)[^@\s]+@/);
  });

  it("ignores the per-environment local settings files", () => {
    const ignore = readFileSync(join(root, ".gitignore"), "utf8");
    expect(ignore).toMatch(/\.staging\.vars/);
    expect(ignore).toMatch(/\.production\.vars/);
  });

  it("deploys each environment with its own script, and production only by name", () => {
    const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts as Record<string, string>;
    expect(scripts["deploy:staging"]).toContain("--env staging");
    expect(scripts["deploy:production"]).not.toContain("--env");
    expect(scripts.deploy).toBe("npm run deploy:production");
    expect(scripts["rollback:staging"]).toContain("--env staging");
    expect(scripts["rollback:production"]).toContain("rollback");
  });
});

describe("the release pipeline", () => {
  const yml = readFileSync(join(root, "..", ".github", "workflows", "step-18-deploy.yml"), "utf8");
  const job = (name: string) => {
    const start = yml.indexOf(`\n  ${name}:`);
    expect(start, `job ${name}`).toBeGreaterThan(-1);
    const rest = yml.slice(start + 1);
    const next = rest.slice(1).search(/\n  [a-z-]+:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };

  it("runs the tests first, including the cross-tenant suite, on every push", () => {
    expect(yml).toMatch(/\n  push:/);
    expect(job("test")).toContain("npm test");
    expect(job("test")).toContain("Tenant isolation");
  });

  it("deploys to staging only from main, after the tests, and smoke-tests it", () => {
    const j = job("deploy-staging");
    expect(j).toMatch(/needs:\s*test/);
    expect(j).toContain("refs/heads/main");
    expect(j).toContain("deploy:staging");
    expect(j).toContain("npm run smoke");
  });

  it("gates production on the eval, then on a human approval", () => {
    const gateJob = job("eval-gate");
    expect(gateJob).toMatch(/needs:\s*deploy-staging/);
    expect(gateJob).toContain("npm run evals");
    const prod = job("deploy-production");
    expect(prod).toMatch(/needs:\s*eval-gate/);
    expect(prod).toMatch(/environment:\s*production/); // GitHub's required reviewers hold the job until someone approves
    expect(prod).toContain("deploy:production");
    expect(prod).toContain("npm run smoke");
  });

  it("never runs the eval gate silently skipped: a missing token fails the job", () => {
    expect(job("eval-gate")).toMatch(/exit 1/);
  });

  it("uses repository secrets only through the secrets context, and writes none", () => {
    expect(yml).not.toMatch(/sk-ant-|cfut_|[A-Za-z0-9_-]{40,}/);
    for (const m of yml.matchAll(/\$\{\{\s*secrets\.([A-Z_]+)/g)) expect(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "ANTHROPIC_API_KEY", "EVAL_MCP_TOKEN", "DATABASE_URL_STAGING", "DATABASE_URL_PRODUCTION"]).toContain(m[1]);
  });

  it("does not let two releases deploy at once", () => {
    expect(yml).toContain("concurrency:");
  });
});

describe("the eval gate", () => {
  const pass = (n: number, total: number) => Array.from({ length: total }, (_, i) => ({ id: String(i), prompt: "", pass: i < n, expected: "", got: "", reason: "" }));
  it("passes at or above the baseline and fails below it", () => {
    expect(gate(pass(26, 30), 0.85).ok).toBe(true);
    expect(gate(pass(25, 30), 0.85).ok).toBe(false);
    expect(passRate(pass(15, 30))).toBe(0.5);
  });
  it("never passes an empty run", () => {
    expect(gate([], 0).ok).toBe(false);
  });
  it("has a baseline between 0 and 1 that is not zero", () => {
    const { minPassRate } = JSON.parse(readFileSync(join(root, "evals", "tools-baseline.json"), "utf8"));
    expect(minPassRate).toBeGreaterThan(0);
    expect(minPassRate).toBeLessThanOrEqual(1);
  });
});

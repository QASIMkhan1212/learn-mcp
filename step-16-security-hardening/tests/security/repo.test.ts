// Secrets hygiene, checked on the files themselves (node project).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..");
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? (n === "generated" ? [] : walk(join(dir, n))) : [join(dir, n)]));
const source = walk(join(root, "src")).filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith("generated.ts"));

describe("secrets", () => {
  it("has no secret-looking literal in src", () => {
    const patterns = [/postgres(ql)?:\/\/[^\s"'`$]+:[^\s"'`@$]+@/i, /\bsk_(live|test)_[A-Za-z0-9]{10,}/, /\bwhsec_[A-Za-z0-9+/=]{16,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAKIA[0-9A-Z]{16}\b/, /\bBearer [A-Za-z0-9._-]{30,}/];
    for (const file of source) for (const p of patterns) expect(readFileSync(file, "utf8"), `${file} ${p}`).not.toMatch(p);
  });

  it("keeps .dev.vars out of git and ships only a placeholder example", () => {
    const ignore = readFileSync(join(root, "..", ".gitignore"), "utf8");
    expect(ignore).toMatch(/\.dev\.vars/);
    const example = readFileSync(join(root, ".dev.vars.example"), "utf8");
    expect(example).toContain("REQUEST_STATE_SECRET");
    for (const line of example.split("\n").filter((l) => /^[A-Z_]+=/.test(l))) expect(line.split("=")[1] ?? "", line).toMatch(/^$|replace|your|change|example|placeholder|<|\.\.\.|postgres:\/\/user:password@/i);
  });

  it("puts no secret in wrangler.jsonc vars", () => {
    const config = readFileSync(join(root, "wrangler.jsonc"), "utf8");
    const blocks = [...config.matchAll(/"vars":\s*\{[^}]*\}/g)].map((m) => m[0]);
    expect(blocks.length).toBeGreaterThan(0);
    for (const vars of blocks) expect(vars).not.toMatch(/SECRET|PASSWORD|TOKEN|KEY/i);
  });
});

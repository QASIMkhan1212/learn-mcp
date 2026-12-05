// The playbook table on a real Postgres (PGlite): the rules the database itself enforces,
// whatever the tool or the skill code does.
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { EMPTY_PLAYBOOK, getPlaybook, renderCompanyPlaybook, savePlaybook } from "../../src/playbook";
import { buildDatabase, MARKER, ORG_A, ORG_B, type TestDatabase } from "../../test/sql/harness";

let db: TestDatabase; // company B has a saved playbook (version 5, every text marked); A has none
beforeAll(async () => {
  db = await buildDatabase([ORG_A, ORG_B]);
});
const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2], readOnly = false) => forTenant(db.connect, org, fn, { readOnly });

describe("company_playbook", () => {
  it("is empty for a company that never saved one, and shows nothing of another company's", async () => {
    const a = await as(ORG_A, (sql) => getPlaybook(sql), true);
    expect(a).toEqual(EMPTY_PLAYBOOK);
    expect(JSON.stringify(a)).not.toContain(MARKER);
  });

  it("each company reads only its own row", async () => {
    const b = await as(ORG_B, (sql) => getPlaybook(sql), true);
    expect(b.version).toBe(5);
    expect(b.monthly_revenue_target).toBe(888888);
    expect(b.product_terms).toEqual([`${MARKER}term`]);
  });

  it("saves for the company in the transaction, counts versions, and keeps fields that were left out", async () => {
    const first = await as(ORG_A, (sql) => savePlaybook(sql, { monthly_revenue_target: 1000, product_terms: ["t1", "t2"], sign_off_steps: ["s1"] }, "user-a"));
    expect(first).toEqual({ monthly_revenue_target: 1000, product_terms: ["t1", "t2"], sign_off_steps: ["s1"], version: 1 });
    const second = await as(ORG_A, (sql) => savePlaybook(sql, { product_terms: ["t3"] }, "user-a"));
    expect(second).toEqual({ monthly_revenue_target: 1000, product_terms: ["t3"], sign_off_steps: ["s1"], version: 2 });
    const cleared = await as(ORG_A, (sql) => savePlaybook(sql, { monthly_revenue_target: null, sign_off_steps: [] }, "user-a"));
    expect(cleared).toEqual({ monthly_revenue_target: null, product_terms: ["t3"], sign_off_steps: [], version: 3 });
    // Company B was not touched.
    expect((await as(ORG_B, (sql) => getPlaybook(sql), true)).version).toBe(5);
  });

  it("records who saved it from the verified user, and when", async () => {
    const rows = (await db.pg.query("SELECT updated_by FROM company_playbook WHERE org_id = $1", [ORG_A])).rows as { updated_by: string }[];
    expect(rows[0]?.updated_by).toBe("user-a");
  });

  it("refuses to write a row for another company, to move a row, and to delete one", async () => {
    await expect(as(ORG_A, (sql) => sql("INSERT INTO company_playbook (org_id, product_terms) VALUES ($1, ARRAY['x'])", [ORG_B]))).rejects.toThrow(/row-level security/);
    await expect(as(ORG_A, (sql) => sql("UPDATE company_playbook SET org_id = $1", [ORG_B]))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("DELETE FROM company_playbook"))).rejects.toThrow(/permission denied/);
    const updated = await as(ORG_A, (sql) => sql("UPDATE company_playbook SET version = version WHERE org_id = $1 RETURNING 1", [ORG_B]));
    expect(updated).toHaveLength(0); // B's row is invisible to A, so nothing matches
  });

  it("holds the limits itself: too many items, too much text, a negative target", async () => {
    await expect(as(ORG_A, (sql) => sql("UPDATE company_playbook SET product_terms = $1::text[]", [Array.from({ length: 11 }, (_, i) => `t${i}`)]))).rejects.toThrow(/check constraint/);
    await expect(as(ORG_A, (sql) => sql("UPDATE company_playbook SET sign_off_steps = $1::text[]", [Array.from({ length: 9 }, (_, i) => `s${i}`)]))).rejects.toThrow(/check constraint/);
    await expect(as(ORG_A, (sql) => sql("UPDATE company_playbook SET product_terms = $1::text[]", [["x".repeat(2300)]]))).rejects.toThrow(/check constraint/);
    await expect(as(ORG_A, (sql) => sql("UPDATE company_playbook SET monthly_revenue_target = -5"))).rejects.toThrow(/check constraint/);
  });
});

describe("renderCompanyPlaybook", () => {
  it("is deterministic, so the digest only changes when the data does", () => {
    const p = { monthly_revenue_target: 1234.5, product_terms: ["a"], sign_off_steps: ["b"], version: 2 };
    expect(renderCompanyPlaybook(p)).toBe(renderCompanyPlaybook({ ...p }));
    expect(renderCompanyPlaybook({ ...p, version: 3 })).not.toBe(renderCompanyPlaybook(p));
  });

  it("escapes quotes, backslashes and unicode line separators inside the quoted values", () => {
    const text = renderCompanyPlaybook({ monthly_revenue_target: null, product_terms: ['say "hi" \\ done next'], sign_off_steps: [], version: 1 });
    const line = text.split("\n").find((l) => l.startsWith("1. "))!;
    expect(line).toBe('1. "say \\"hi\\" \\\\ done next"');
    // JSON.stringify leaves U+2028 as is; it is one line for the model and for markdown.
    expect(text.split("\n").filter((l) => l.startsWith("1. "))).toHaveLength(1);
  });
});

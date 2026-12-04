// Search by meaning on a real Postgres with pgvector (PGlite), with the OFFLINE test
// embedder. The test embedder matches shared words, not meaning, so these tests prove the
// plumbing (splitting, citations, ordering, threshold, tenant scoping, indexes). Whether
// "PO" finds "purchase order" can only be measured with the real model: npm run eval:retrieval.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadQuestions, score, type EvalRow } from "../../scripts/eval-lib";
import { forTenant } from "../../src/db";
import { checkVectors, DIMENSIONS, testEmbedder, toVectorLiteral } from "../../src/embed";
import { MAX_DOCUMENT_CHARS, MAX_PASSAGES, splitPolicy } from "../../src/passages";
import { applyThreshold, replaceDocument, searchPassages, searchProducts } from "../../src/search";
import { buildDatabase, MARKER, ORG_A, ORG_B, type TestDatabase } from "../../test/sql/harness";

const embed = testEmbedder();
const one = async (text: string) => (await embed([text]))[0] ?? [];
const baseline = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "evals", "baseline.json"), "utf8")) as { threshold: number; foundInTop3: number; abstained: number };

let db: TestDatabase; // A = acme-traders rules (15% limit), B = bright-retail rules (8% limit, marked)
beforeAll(async () => {
  db = await buildDatabase([ORG_A, ORG_B]);
});
const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2]) => forTenant(db.connect, org, fn, { readOnly: true });
const search = async (org: string, question: string) => as(org, async (sql) => searchPassages(sql, await one(question), 3));

describe("the retrieval question set (the CI gate)", () => {
  it("finds the cited rule and abstains where it should, at least as well as the recorded baseline", async () => {
    const orgFor: Record<string, string> = { "acme-traders": ORG_A, "bright-retail": ORG_B };
    const rows: EvalRow[] = [];
    for (const question of loadQuestions()) rows.push({ question, hits: await search(orgFor[question.company] ?? ORG_A, question.question) });
    const result = score(rows, baseline.threshold);
    // The message lists every failing question, so a drop is easy to read.
    expect(result.failures).toEqual([]);
    expect(result.foundInTop3).toBeGreaterThanOrEqual(baseline.foundInTop3);
    expect(result.abstained).toBeGreaterThanOrEqual(baseline.abstained);
    expect(result.answerable).toBe(10);
    expect(result.abstainable).toBe(2);
  });

  it("has six questions per company, five answerable and one off-topic", () => {
    for (const company of ["acme-traders", "bright-retail"]) {
      const own = loadQuestions().filter((q) => q.company === company);
      expect(own).toHaveLength(6);
      expect(own.filter((q) => q.expect === "abstain")).toHaveLength(1);
    }
  });

  it("a worse search would fail: with an impossible threshold, nothing is found", async () => {
    const q = loadQuestions().find((x) => x.id === "a1");
    if (!q) throw new Error("missing question");
    const result = score([{ question: q, hits: await search(ORG_A, q.question) }], 0.99);
    expect(result.foundInTop3).toBe(0);
  });
});

describe("tenant isolation of search", () => {
  it("each company gets its OWN rule for the same question", async () => {
    const question = "What is the most discount staff can give without approval?";
    const a = await search(ORG_A, question);
    const b = await search(ORG_B, question);
    expect(a[0]?.content).toContain("15%");
    expect(b[0]?.content).toContain("8%");
    expect(b[0]?.title.startsWith(MARKER)).toBe(true);
    expect(JSON.stringify(a)).not.toContain(MARKER);
  });

  it("never returns the other company's passage, even when asked in that company's exact words", async () => {
    const hits = await search(ORG_A, "A cheque that bounces adds a fee of 1,500 rupees"); // B's rule, word for word
    expect(JSON.stringify(hits)).not.toContain(MARKER);
    expect(hits.every((h) => !h.content.includes("1,500"))).toBe(true);
  });

  it("product search is scoped the same way", async () => {
    const hits = await as(ORG_A, async (sql) => searchProducts(sql, await one("light bulb to light a room"), 20));
    expect(hits.length).toBeGreaterThan(0);
    expect(JSON.stringify(hits)).not.toContain(MARKER);
    expect(hits[0]?.name).toBe("LED Bulb 12W");
  });

  it("a company with no documents gets nothing, so the tool abstains", async () => {
    const fresh = await buildDatabase([ORG_A, ORG_B]);
    await fresh.pg.exec(`DELETE FROM policy_passages WHERE org_id = '${ORG_A}'; DELETE FROM policy_documents WHERE org_id = '${ORG_A}'`);
    const hits = await forTenant(fresh.connect, ORG_A, async (sql) => searchPassages(sql, await one("discount"), 3));
    expect(hits).toEqual([]);
    expect(applyThreshold(hits, 0.5)).toEqual({ kept: [], best: null });
  });

  it("with no company set, a search sees nothing", async () => {
    const conn = await db.connect();
    const rows = (await conn.query("SELECT (SELECT count(*) FROM policy_passages)::int AS p, (SELECT count(*) FROM policy_documents)::int AS d")).rows[0];
    await conn.end();
    expect(rows).toEqual({ p: 0, d: 0 });
  });
});

describe("citations and the threshold", () => {
  it("returns the document, the line and a similarity, nearest first", async () => {
    const hits = await search(ORG_A, "Do I need written approval to give a customer a discount above 15%?");
    expect(hits[0]).toMatchObject({ document_id: "discount-policy", title: "Discount policy", line: 4 });
    expect(hits[0]?.similarity).toBeGreaterThan(hits[1]?.similarity ?? 1);
    expect(hits).toHaveLength(3);
  });

  it("citations point at the real line of the source file (title and blank line count)", async () => {
    const file = readFileSync(join(import.meta.dirname, "..", "..", "data", "policies", "acme-traders", "discount-policy.txt"), "utf8").split("\n");
    const hit = (await search(ORG_A, "Do I need written approval to give a customer a discount above 15%?"))[0];
    expect(file[(hit?.line ?? 0) - 1]).toContain(hit?.content.slice(0, 30));
  });

  it("abstains below the threshold and still reports how close the nearest miss was", async () => {
    const hits = await search(ORG_A, "What is the weather forecast for Karachi tomorrow?");
    const { kept, best } = applyThreshold(hits, baseline.threshold);
    expect(kept).toEqual([]);
    expect(best).toBeLessThan(baseline.threshold);
  });

  it("keeps only hits at or above the threshold", () => {
    const hits = [{ similarity: 0.9 }, { similarity: 0.5 }, { similarity: 0.49 }];
    expect(applyThreshold(hits, 0.5).kept).toHaveLength(2);
    expect(applyThreshold(hits, 0.95).kept).toHaveLength(0);
  });
});

describe("add_policy_document at the data layer", () => {
  it("replaces the previous version, drops rules that were removed, and leaves other companies alone", async () => {
    const fresh = await buildDatabase([ORG_A, ORG_B]);
    const before = async (org: string) => Number((await fresh.pg.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = 'discount-policy'", [org])).rows[0]?.n);
    expect(await before(ORG_A)).toBe(6);
    const text = "# Discount policy\n\n1. Sales staff may give a discount of up to 20% without approval.\n";
    const split = splitPolicy(text);
    if (!split.ok) throw new Error(split.message);
    const vectors = await embed(split.passages.map((p) => p.content));
    const passages = split.passages.map((p, i) => ({ ...p, embedding: vectors[i] ?? [] }));
    const result = await forTenant(fresh.connect, ORG_A, (sql) => replaceDocument(sql, { document_id: "discount-policy", title: "Discount policy v2" }, passages));
    expect(result.replaced).toBe(true);
    expect(await before(ORG_A)).toBe(1);
    expect(await before(ORG_B)).toBe(6); // the same document_id in another company is untouched
    const hit = (await forTenant(fresh.connect, ORG_A, async (sql) => searchPassages(sql, await one("discount without approval"), 1)))[0];
    expect(hit).toMatchObject({ title: "Discount policy v2", line: 3 });
    expect(hit?.content).toContain("20%");
  });

  it("a failed insert rolls back the whole replacement: the old version survives", async () => {
    const fresh = await buildDatabase([ORG_A, ORG_B]);
    const bad = [{ line: 1, content: "a rule that is fine", embedding: [1, 2, 3] }]; // wrong dimension
    await expect(forTenant(fresh.connect, ORG_A, (sql) => replaceDocument(sql, { document_id: "discount-policy", title: "x" }, bad))).rejects.toThrow();
    const n = (await fresh.pg.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = 'discount-policy'", [ORG_A])).rows[0]?.n;
    expect(n).toBe(6);
  });

  it("a company cannot replace or delete another company's document", async () => {
    await expect(forTenant(db.connect, ORG_A, (sql) => sql("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'x-doc', 'x')", [ORG_B]))).rejects.toThrow(/row-level security/);
    const deleted = await forTenant(db.connect, ORG_A, (sql) => sql("DELETE FROM policy_documents WHERE org_id = $1 RETURNING 1", [ORG_B]));
    expect(deleted).toEqual([]);
  });
});

describe("splitting a document into passages", () => {
  it("makes one passage per rule, numbered by the file's own line numbers", () => {
    const result = splitPolicy("# Returns\n\n1. First rule is here.\n2) Second rule is here.\n- Third rule is here.\n\nA plain fourth rule.");
    expect(result).toEqual({
      ok: true,
      passages: [
        { line: 3, content: "First rule is here." },
        { line: 4, content: "Second rule is here." },
        { line: 5, content: "Third rule is here." },
        { line: 7, content: "A plain fourth rule." },
      ],
    });
  });

  it("handles Windows line endings", () => {
    expect(splitPolicy("1. First rule is here.\r\n2. Second rule is here.\r\n")).toMatchObject({ ok: true, passages: [{ line: 1 }, { line: 2 }] });
  });

  it("refuses an empty document, a huge one, too many rules, a rule that is too long and control characters", () => {
    expect(splitPolicy("# only a title\n\n")).toMatchObject({ ok: false });
    expect(splitPolicy("x".repeat(MAX_DOCUMENT_CHARS + 1))).toMatchObject({ ok: false, message: expect.stringContaining("limit") });
    const many = Array.from({ length: MAX_PASSAGES + 1 }, (_, i) => `Rule number ${i} is here.`).join("\n");
    expect(splitPolicy(many)).toMatchObject({ ok: false, message: expect.stringContaining("rules") });
    expect(splitPolicy(`1. ${"long ".repeat(250)}`)).toMatchObject({ ok: false, message: expect.stringContaining("Line 1") });
    expect(splitPolicy("A rule with a \u0007 bell in it.")).toMatchObject({ ok: false, message: expect.stringContaining("control") });
  });
});

describe("embeddings", () => {
  it("the test embedder gives unit-length vectors of exactly 1,024 numbers, the same every time", async () => {
    const [a, b] = await embed(["discount policy", "discount policy"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...(a ?? []))).toBeCloseTo(1, 6);
    expect(checkVectors([a], 1)).toHaveLength(1);
  });

  it("checkVectors fails loudly on the wrong count, the wrong size or a non-number", () => {
    expect(() => checkVectors([], 1)).toThrow("0 vectors for 1 texts");
    expect(() => checkVectors([[1, 2, 3]], 1)).toThrow("1024");
    expect(() => checkVectors([new Array(DIMENSIONS).fill(Number.NaN)], 1)).toThrow("finite");
    expect(() => checkVectors(undefined, 1)).toThrow();
  });

  it("the database refuses a vector of the wrong size", async () => {
    await expect(db.pg.query("SELECT $1::vector(1024)", [toVectorLiteral([1, 2, 3])])).rejects.toThrow(/dimensions/);
  });
});

describe("indexes", () => {
  const plan = async (setting: string) => {
    const vector = toVectorLiteral(await one("discount approval"));
    const lines = await forTenant(db.connect, ORG_A, async (sql) => {
      for (const one of setting.split(",")) await sql(`SET LOCAL ${one.trim()}`);
      return sql("EXPLAIN (COSTS OFF) SELECT 1 - (embedding <=> $1::vector) FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 3", [vector]);
    });
    return lines.map((r) => String(r["QUERY PLAN"])).join("\n");
  };

  it("at this size Postgres ignores the HNSW index and sorts the company's rows exactly; the index exists and can be used", async () => {
    const normal = await plan("enable_seqscan = on");
    expect(normal).toContain("Sort Key"); // every one of the company's passages is compared (exact, and fast at this size)
    expect(normal).not.toContain("policy_passages_embedding_hnsw");
    // Forbid the alternatives to see the index being chosen: it is there, it is just not worth it yet.
    expect(await plan("enable_seqscan = off, enable_bitmapscan = off, enable_sort = off")).toContain("policy_passages_embedding_hnsw");
  });

  it("a search turns on iterative scan for its own transaction only", async () => {
    const value = await forTenant(db.connect, ORG_A, async (sql) => {
      await searchPassages(sql, await one("discount"), 3);
      return (await sql("SELECT current_setting('hnsw.iterative_scan') AS v"))[0]?.v;
    });
    expect(value).toBe("relaxed_order");
    const after = await forTenant(db.connect, ORG_A, async (sql) => (await sql("SELECT current_setting('hnsw.iterative_scan', true) AS v"))[0]?.v);
    expect(after).not.toBe("relaxed_order");
  });
});

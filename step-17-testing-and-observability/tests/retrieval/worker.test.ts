// The search tools through the whole Worker (real sign-in, tokens, router, tools), with the
// offline test embedder and a stand-in Postgres driver whose similarities the test controls.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectAs, signUpAndConnect, type Person, callConfirmed } from "../../test/workers/helpers";
import { calls, searchStub, setFailNext, wire } from "../../test/workers/stub-sql";

const out = <T>(r: { structuredContent?: unknown }) => r.structuredContent as T;
const text = (r: { content?: unknown }) => JSON.stringify(r.content);
const rejected = (p: Promise<{ isError?: boolean }>) => p.then((r) => r.isError === true).catch(() => true);

let ada: Person; // admin of her own company
let adaOrg: string;

beforeAll(async () => {
  ada = await signUpAndConnect("ada-search@example.com", "Ada Search");
  adaOrg = String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(ada.userId).first<{ id: string }>())?.id);
});
beforeEach(() => {
  calls.length = 0;
  wire.length = 0;
  searchStub.similarities = [0.82, 0.61, 0.31];
  searchStub.documentExists = false;
});

describe("search_sales_policy", () => {
  it("returns the passages above the threshold with document, line and similarity, and tells the model to cite", async () => {
    const client = await connectAs(ada);
    const result = await client.callTool({ name: "search_sales_policy", arguments: { question: "Do I need approval for a 20% discount?" } });
    expect(result.isError).toBeFalsy();
    const body = out<{ abstained: boolean; passages: { document_id: string; line: number; similarity: number }[]; threshold: number }>(result);
    expect(body.abstained).toBe(false);
    expect(body.passages.map((p) => [p.document_id, p.line, p.similarity])).toEqual([["discount-policy", 4, 0.82], ["discount-policy", 3, 0.61]]); // 0.31 is below 0.5
    expect(body.threshold).toBe(0.5);
    expect(text(result)).toContain("line 4");
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "search_sales_policy")?.description).toMatch(/cite/i);
  });

  it("abstains, with no passages, when nothing clears the threshold", async () => {
    searchStub.similarities = [0.42, 0.3, 0.2];
    const result = await (await connectAs(ada)).callTool({ name: "search_sales_policy", arguments: { question: "What is the weather in Karachi?" } });
    const body = out<{ abstained: boolean; passages: unknown[]; bestSimilarity: number; message: string }>(result);
    expect(body).toMatchObject({ abstained: true, passages: [], bestSimilarity: 0.42 });
    expect(body.message).toContain("do not cover");
    expect(text(result)).not.toContain("Discount policy"); // not even the closest wrong passage
  });

  it("searches inside a read-only transaction for the company in the token, with the question as a 1,024-number vector parameter", async () => {
    await (await connectAs(ada)).callTool({ name: "search_sales_policy", arguments: { question: "discount rules" } });
    expect(wire[0]?.text).toBe("BEGIN READ ONLY");
    expect(wire[1]?.params).toEqual([adaOrg]);
    const search = calls.find((c) => c.text.includes("FROM policy_passages"));
    expect(search?.params[0]).toMatch(/^\[(-?[\d.e-]+,){1023}-?[\d.e-]+\]$/);
    expect(search?.text).not.toContain(adaOrg);
    expect(search?.params[1]).toBe(3);
  });

  it("rejects a question that is too short or too long before any embedding or SQL", async () => {
    const client = await connectAs(ada);
    expect(await rejected(client.callTool({ name: "search_sales_policy", arguments: { question: "hi" } }))).toBe(true);
    expect(await rejected(client.callTool({ name: "search_sales_policy", arguments: { question: "x".repeat(501) } }))).toBe(true);
    expect(wire).toHaveLength(0);
  });

  it("when the database fails it answers generically and logs no question text", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => void logged.push(String(line)));
    setFailNext(true);
    const result = await (await connectAs(ada)).callTool({ name: "search_sales_policy", arguments: { question: "secret customer question" } });
    spy.mockRestore();
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("temporarily unavailable");
    expect(logged.join("\n")).not.toContain("secret customer question");
    expect(logged.join("\n")).not.toContain("hunter2");
  });
});

describe("find_products", () => {
  it("returns products above the product threshold", async () => {
    searchStub.similarities = [0.7, 0.3];
    const result = await (await connectAs(ada)).callTool({ name: "find_products", arguments: { query: "something to light a room" } });
    const body = out<{ abstained: boolean; products: { name: string }[] }>(result);
    expect(body.abstained).toBe(false);
    expect(body.products.map((p) => p.name)).toEqual(["LED Bulb 12W"]);
  });

  it("abstains when nothing in the catalog is close", async () => {
    searchStub.similarities = [0.2, 0.1];
    const result = await (await connectAs(ada)).callTool({ name: "find_products", arguments: { query: "a vaccine fridge", limit: 2 } });
    expect(out<{ abstained: boolean }>(result).abstained).toBe(true);
    expect(text(result)).toContain("ABSTAIN");
  });

  it("limits the result count to 1 to 10", async () => {
    const client = await connectAs(ada);
    expect(await rejected(client.callTool({ name: "find_products", arguments: { query: "light", limit: 11 } }))).toBe(true);
    expect(await rejected(client.callTool({ name: "find_products", arguments: { query: "light", limit: 0 } }))).toBe(true);
  });
});

describe("add_policy_document", () => {
  const doc = { document_id: "discount-policy", title: "Discount policy", text: "# Discount policy\n\n1. Sales staff may give a discount of up to 20% without approval.\n2. Anything above 20% needs the manager." };

  it("splits, embeds and replaces the document in one transaction for the token's company", async () => {
    searchStub.documentExists = true;
    const client = await connectAs(ada);
    const asked = await client.callTool({ name: "add_policy_document", arguments: doc }); // replacing asks first, and changes nothing
    expect(out<{ needs_confirmation: boolean }>(asked).needs_confirmation).toBe(true);
    expect(wire.some((w) => /INSERT|DELETE/.test(w.text))).toBe(false);
    calls.length = 0;
    wire.length = 0;
    const result = await client.callTool({ name: "add_policy_document", arguments: { ...doc, confirmation: out<{ confirmation: string }>(asked).confirmation } });
    expect(result.isError).toBeFalsy();
    expect(out<{ passages: number; replaced: boolean }>(result)).toMatchObject({ passages: 2, replaced: true });
    expect(wire[0]?.text).toBe("BEGIN"); // read-write
    expect(wire[1]?.params).toEqual([adaOrg]);
    expect(wire.at(-1)?.text).toBe("COMMIT");
    const starts = ["SELECT 1 AS x FROM policy_documents", "DELETE FROM policy_passages", "DELETE FROM policy_documents", "INSERT INTO policy_documents", "INSERT INTO policy_passages"];
    const statements = calls.map((c) => c.text.replace(/\s+/g, " ").trim());
    expect(statements).toHaveLength(starts.length);
    starts.forEach((s, i) => expect(statements[i]?.startsWith(s)).toBe(true));
    const insert = calls.at(-1);
    expect(insert?.params[1]).toEqual([3, 4]); // lines of the source text: the citations
    expect((insert?.params[3] as string[]).every((v) => v.split(",").length === 1024)).toBe(true);
    for (const c of calls) expect(c.params).not.toContain(adaOrg); // the company is set in the database
  });

  it("reports an added document when there was no earlier version", async () => {
    const result = await callConfirmed(await connectAs(ada), "add_policy_document", { ...doc, document_id: "new-doc" });
    expect(out<{ replaced: boolean }>(result).replaced).toBe(false);
  });

  it("refuses members with a 403 message, before any embedding or SQL", async () => {
    await env.DB.prepare('UPDATE member SET "role" = \'member\' WHERE "userId" = ?1 AND "organizationId" = ?2').bind(ada.userId, adaOrg).run();
    try {
      const result = await callConfirmed(await connectAs(ada), "add_policy_document", doc);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("403");
      expect(wire).toHaveLength(0);
    } finally {
      await env.DB.prepare('UPDATE member SET "role" = \'admin\' WHERE "userId" = ?1 AND "organizationId" = ?2').bind(ada.userId, adaOrg).run();
    }
  });

  it("returns clear errors for documents that are too large, empty or malformed, and runs no SQL", async () => {
    const client = await connectAs(ada);
    expect(await rejected(client.callTool({ name: "add_policy_document", arguments: { ...doc, text: "x".repeat(20_001) } }))).toBe(true); // schema limit
    expect(await rejected(client.callTool({ name: "add_policy_document", arguments: { ...doc, document_id: "Bad Id!" } }))).toBe(true);
    const tooMany = await client.callTool({ name: "add_policy_document", arguments: { ...doc, text: Array.from({ length: 201 }, (_, i) => `Rule number ${i} is here.`).join("\n") } });
    expect(tooMany.isError).toBe(true);
    expect(text(tooMany)).toContain("limit is 200");
    const empty = await client.callTool({ name: "add_policy_document", arguments: { ...doc, text: "# just a title" } });
    expect(empty.isError).toBe(true);
    expect(text(empty)).toContain("No rules found");
    const longLine = await client.callTool({ name: "add_policy_document", arguments: { ...doc, text: `1. ${"long ".repeat(250)}` } });
    expect(text(longLine)).toContain("Line 1");
    expect(wire).toHaveLength(0);
  });

  it("rolls back if the database fails midway, and says so generically", async () => {
    setFailNext(true);
    const result = await callConfirmed(await connectAs(ada), "add_policy_document", doc);
    expect(result.isError).toBe(true);
    expect(wire.at(-1)?.text).toBe("ROLLBACK");
  });
});

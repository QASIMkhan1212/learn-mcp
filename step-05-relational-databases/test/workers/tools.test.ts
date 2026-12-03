import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../../src/queries";
import { calls, setFailNext } from "./stub-sql";
import { connectAs, signUpAndConnect, type Person } from "./helpers";

const structured = <T>(r: { structuredContent?: unknown }) => r.structuredContent as T;

let ada: Person;
let ben: Person;
let adaOrg: string;
let benOrg: string;

async function orgOf(userId: string): Promise<string> {
  const row = await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(userId).first<{ id: string }>();
  return String(row?.id);
}

beforeAll(async () => {
  ada = await signUpAndConnect("ada-tools@example.com", "Ada Tools");
  ben = await signUpAndConnect("ben-tools@example.com", "Ben Tools");
  adaOrg = await orgOf(ada.userId);
  benOrg = await orgOf(ben.userId);
});
beforeEach(() => {
  calls.length = 0;
});

describe("tool definitions", () => {
  it("offers four tools, all read-only, each with a description and output schema", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["answer_business_question", "compare_designs", "describe_schema", "list_company_members"]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.description?.length ?? 0).toBeGreaterThan(60);
      expect(tool.outputSchema).toBeDefined();
    }
  });

  it("never accepts SQL, a company or a user as input", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    for (const tool of tools) {
      const names = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      for (const forbidden of ["sql", "query", "org_id", "orgId", "company", "user_id", "userId"]) {
        expect(names).not.toContain(forbidden);
      }
    }
  });

  it("lists exactly the ten named questions", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    const tool = tools.find((t) => t.name === "answer_business_question");
    const schema = tool?.inputSchema as unknown as { properties: { question: { enum: string[] } } };
    expect(schema.properties.question.enum).toEqual([...QUESTION_NAMES]);
    expect(QUESTION_NAMES).toHaveLength(10);
  });
});

describe("answer_business_question", () => {
  it("scopes every query to the signed-in user's company, taken from the token", async () => {
    await (await connectAs(ada)).callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
    await (await connectAs(ben)).callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.params[0]).toBe(adaOrg);
    expect(calls[1]?.params[0]).toBe(benOrg);
    expect(adaOrg).not.toBe(benOrg);
  });

  it("passes the limit only to ranking questions", async () => {
    const client = await connectAs(ada);
    await client.callTool({ name: "answer_business_question", arguments: { question: "top_products", limit: 3 } });
    await client.callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
    expect(calls[0]?.params).toEqual([adaOrg, 3]);
    expect(calls[1]?.params).toEqual([adaOrg]);
  });

  it("returns rows as structured content with a short text summary", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
    expect(result.isError).toBeFalsy();
    expect(structured<{ rows: unknown[] }>(result).rows).toHaveLength(1);
    expect(JSON.stringify(result.content)).toContain("Monthly revenue");
  });

  it("says so plainly when the company has no data yet", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "answer_business_question", arguments: { question: "top_products" } });
    expect(JSON.stringify(result.content)).toContain("no data for your company yet");
  });

  it("rejects a question that is not on the list", async () => {
    const client = await connectAs(ada);
    const outcome = await client
      .callTool({ name: "answer_business_question", arguments: { question: "drop_table_customers" } })
      .then((r) => r.isError === true)
      .catch(() => true);
    expect(outcome).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("hides database error details from the model", async () => {
    setFailNext(true);
    const result = await (await connectAs(ada)).callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain("try again");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("neon.tech");
  });
});

describe("compare_designs", () => {
  it("runs the question on both designs and reports the differences and anomalies", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "compare_designs", arguments: { question: "monthly_revenue" } });
    expect(result.isError).toBeFalsy();
    const out = structured<{ normalized: unknown[]; flat: unknown[]; onlyInFlat: unknown[]; anomalies: { rowsWithSeveralProductsInOneCell: number } }>(result);
    expect(out.normalized).toHaveLength(1);
    expect(out.flat).toHaveLength(1);
    expect(out.onlyInFlat).toHaveLength(1); // revenue 100 (flat) vs 90 (normalized)
    expect(out.anomalies.rowsWithSeveralProductsInOneCell).toBe(3);
    // Every query, on both designs, was scoped to the caller's company.
    expect(calls.length).toBeGreaterThanOrEqual(7);
    for (const call of calls) expect(call.params[0]).toBe(adaOrg);
  });
});

describe("describe_schema", () => {
  it("describes tables without touching business data or a company", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "describe_schema", arguments: { table: "customers" } });
    expect(result.isError).toBeFalsy();
    const tables = structured<{ tables: { table: string; columns: unknown[]; constraints: { kind: string }[] }[] }>(result).tables;
    expect(tables[0]?.table).toBe("customers");
    expect(tables[0]?.constraints[0]?.kind).toBe("primary key");
    expect(calls[0]?.params).toEqual([["customers"]]);
  });
});

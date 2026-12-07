import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QUESTION_NAMES } from "../../src/queries";
import { calls, setFailNext, wire } from "./stub-sql";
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
  wire.length = 0;
});

describe("tool definitions", () => {
  it("offers thirty-four tools; only the writers write; each has a description and output schema", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_order",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "show_order_form",
      "show_report_task",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
    for (const tool of tools) {
      const writes = ["generate_sales_report", "add_policy_document", "add_to_draft", "approve_report", "start_sales_report", "bulk_import_orders", "clear_draft", "submit_draft", "create_order", "invite_member", "remove_member", "update_company_playbook", "update_company_settings", "upgrade_plan"];
      expect(tool.annotations?.readOnlyHint).toBe(!writes.includes(tool.name));
      expect(tool.annotations?.destructiveHint).toBe(["add_policy_document", "clear_draft", "remove_member", "update_company_playbook", "update_company_settings"].includes(tool.name));
      expect(tool.description?.length ?? 0).toBeGreaterThan(60);
      // generate_sales_report answers with a task (or a pointer), so it has no fixed result shape.
      if (tool.name !== "generate_sales_report") expect(tool.outputSchema).toBeDefined();
    }
  });

  it("never accepts SQL, a company or a user as input", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    for (const tool of tools) {
      const names = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      for (const forbidden of ["sql", "query", "org_id", "orgId", "company", "user_id", "userId"]) {
        // find_products takes a plain-language search text named `query`; it is embedded, never run as SQL.
        if (forbidden === "query" && tool.name === "find_products") continue;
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
    // The plan check (step 20) reads the plans table too; it has its own tests. Here: the question's queries only.
    const queries = calls.filter((c) => !c.text.includes("FROM plans p"));
    expect(queries).toHaveLength(2);
    expect(queries[0]?.params[0]).toBe(adaOrg);
    expect(queries[1]?.params[0]).toBe(benOrg);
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

describe("every tool runs through forTenant", () => {
  it("wraps the queries in one transaction that sets the company from the token, locally", async () => {
    await (await connectAs(ada)).callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
    expect(wire.map((w) => w.text.split("\n")[0])).toEqual([
      "BEGIN READ ONLY",
      "SELECT set_config('app.tenant_id', $1, true)", // `true` = this transaction only
      "SELECT set_config('statement_timeout', '8000', true)",
      expect.stringContaining("SELECT to_char"),
      "COMMIT",
    ]);
    expect(wire[1]?.params).toEqual([adaOrg]); // a parameter, from the verified token
  });

  it("never sets the company at session level, and a failure rolls back", async () => {
    setFailNext(true);
    await (await connectAs(ada)).callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
    expect(wire.at(-1)?.text).toBe("ROLLBACK");
    expect(wire.some((w) => /set_config\([^)]*false\)|^SET /i.test(w.text))).toBe(false);
  });

  it("logs the kind and code of a database error, never its message", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => void logged.push(String(line)));
    setFailNext(true);
    await (await connectAs(ben)).callTool({ name: "list_orders", arguments: {} });
    spy.mockRestore();
    const line = logged.join("\n");
    expect(line).toContain("08006");
    expect(line).toContain(benOrg);
    expect(line).not.toContain("hunter2");
    expect(line).not.toContain("neon.tech");
  });
});

describe("list_orders", () => {
  it("pages: limit+1 rows are fetched, a cursor is returned, and it is handed back for page two", async () => {
    const client = await connectAs(ada);
    const first = structured<{ orders: { order_id: number }[]; nextCursor: string | null }>(
      await client.callTool({ name: "list_orders", arguments: { limit: 2 } }),
    );
    expect(first.orders.map((o) => o.order_id)).toEqual([5, 4]);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(calls[0]?.params[6]).toBe(3);
    await client.callTool({ name: "list_orders", arguments: { limit: 2, cursor: first.nextCursor ?? "" } });
    // The cursor became the (date, id) the next page starts after.
    expect(calls[1]?.params.slice(4, 6)).toEqual(["2026-11-04", 4]);
  });

  it("has no next cursor on the last page", async () => {
    const out = structured<{ nextCursor: string | null }>(await (await connectAs(ada)).callTool({ name: "list_orders", arguments: { limit: 50 } }));
    expect(out.nextCursor).toBeNull();
  });

  it("rejects a forged cursor with a recoverable message", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "list_orders", arguments: { cursor: "not-a-cursor" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("without a cursor");
  });

  it("rejects a bad date or an oversized page before any SQL runs", async () => {
    const client = await connectAs(ada);
    for (const args of [{ from: "yesterday" }, { limit: 500 }, { customer_id: -1 }]) {
      const rejected = await client.callTool({ name: "list_orders", arguments: args }).then((r) => r.isError === true).catch(() => true);
      expect(rejected).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("get_sales_summary and get_order", () => {
  it("summarizes by a fixed grouping and returns ids the other tools need", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "get_sales_summary", arguments: { group_by: "product" } });
    expect(result.isError).toBeFalsy();
    expect(structured<{ rows: { id: number }[] }>(result).rows[0]?.id).toBe(1);
    expect(calls[0]?.params).toEqual([null, null, 12]);
  });

  it("rejects an unknown grouping", async () => {
    const rejected = await (await connectAs(ada)).callTool({ name: "get_sales_summary", arguments: { group_by: "password" } }).then((r) => r.isError === true).catch(() => true);
    expect(rejected).toBe(true);
  });

  it("get_order returns an order with its lines", async () => {
    const found = await (await connectAs(ada)).callTool({ name: "get_order", arguments: { order_id: 7 } });
    expect(found.isError).toBeFalsy();
  });
});

describe("create_order", () => {
  const order = { customer_id: 1, items: [{ product_id: 1, quantity: 2 }, { product_id: 2, quantity: 1 }] };

  it("runs in one read-write transaction and takes the company from the token, not from input", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "create_order", arguments: order });
    expect(result.isError).toBeFalsy();
    expect(wire[0]?.text).toBe("BEGIN");
    expect(wire[1]?.params).toEqual([adaOrg]);
    expect(wire.at(-1)?.text).toBe("COMMIT");
    expect(JSON.stringify(result.content)).toContain("Created order #7");
    const inserts = calls.filter((c) => c.text.includes("INSERT INTO"));
    expect(inserts).toHaveLength(3); // the order, its lines, and its order.created event: all in this one transaction
    for (const insert of inserts) expect(insert.params).not.toContain(adaOrg); // the company is set in the database
  });

  it("copies the price in the database: no price is accepted as input", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    const create = tools.find((t) => t.name === "create_order");
    const itemProps = JSON.stringify(create?.inputSchema);
    expect(itemProps).not.toMatch(/price/i);
  });

  it("fails with a recoverable message, and saves nothing, when a product is unknown", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "create_order", arguments: { customer_id: 1, items: [{ product_id: 1, quantity: 1 }, { product_id: 99, quantity: 1 }] } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Product 99 was not found.");
    expect(calls.some((c) => c.text.includes("INSERT INTO"))).toBe(false);
  });

  it("rejects bad input before any SQL runs", async () => {
    const client = await connectAs(ada);
    const bad = [
      { customer_id: 1, items: [] },
      { customer_id: 1, items: [{ product_id: 1, quantity: 0 }] },
      { customer_id: 1, items: [{ product_id: 1, quantity: 1.5 }] },
      { customer_id: 1, order_date: "2026-13-45", items: [{ product_id: 1, quantity: 1 }] },
      { customer_id: 1, items: Array.from({ length: 21 }, (_, i) => ({ product_id: i + 1, quantity: 1 })) },
    ];
    for (const args of bad) {
      const rejected = await client.callTool({ name: "create_order", arguments: args }).then((r) => r.isError === true).catch(() => true);
      expect(rejected).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("explains a future date and a repeated product", async () => {
    const client = await connectAs(ada);
    const future = await client.callTool({ name: "create_order", arguments: { ...order, order_date: "2999-01-01" } });
    expect(JSON.stringify(future.content)).toContain("in the future");
    const twice = await client.callTool({ name: "create_order", arguments: { customer_id: 1, items: [{ product_id: 1, quantity: 1 }, { product_id: 1, quantity: 2 }] } });
    expect(JSON.stringify(twice.content)).toContain("more than one line");
    expect(calls).toHaveLength(0);
  });
});

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Row, Sql } from "./db";
import { isAdmin, type Identity } from "./identity";
import {
  ANOMALY_QUERIES,
  FLAT_QUESTIONS,
  FLAT_QUESTION_NAMES,
  QUESTIONS,
  QUESTION_NAMES,
  SCHEMA_QUERIES,
  type FlatQuestionName,
} from "./queries";

// Every tool here only reads. None reaches another system.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** One place to build a recoverable error: say what went wrong and what to do next. */
function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/** Never show database internals to the model or the user. Log them for us instead. */
function databaseUnavailable(error: unknown, identity: Identity) {
  console.error(JSON.stringify({ event: "db_error", requestId: identity.requestId, orgId: identity.orgId, message: String(error) }));
  return errorResult("The database could not answer right now. Please try again in a moment.");
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

export function createServer(db: D1Database, sql: Sql, identity: Identity): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });
  // The company comes from the verified sign-in. No tool takes it as input.
  const orgId = identity.orgId;

  // ---- describe_schema --------------------------------------------------------
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the database schema",
      description:
        "Shows the tables of the sales database (customers, categories, products, orders, order_items and the old flat spreadsheet staging.flat_sales) with their columns, primary keys, foreign keys and constraints. Use it when the user asks how the data is organised, what a table holds, or why the design looks the way it does. It describes structure only and returns no business data.",
      inputSchema: z.object({
        table: z
          .enum([...TABLES, "flat_sales"])
          .optional()
          .describe("Describe just this table. Leave out to describe all of them."),
      }),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            constraints: z.array(z.object({ kind: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ table }) => {
      const wanted = table ? [table === "flat_sales" ? "flat_sales" : table] : [...TABLES, "flat_sales"];
      try {
        const columns = await sql(SCHEMA_QUERIES.columns, [wanted]);
        const constraints = await sql(SCHEMA_QUERIES.constraints, [wanted]);
        const kindName: Record<string, string> = { p: "primary key", f: "foreign key", u: "unique", c: "check" };
        const tables = wanted.map((name) => ({
          table: name === "flat_sales" ? "staging.flat_sales" : name,
          columns: columns
            .filter((c) => c.table_name === name)
            .map((c) => ({ name: String(c.column_name), type: String(c.data_type), nullable: c.is_nullable === "YES" })),
          constraints: constraints
            .filter((c) => c.table_name === name)
            .map((c) => ({ kind: kindName[String(c.kind)] ?? String(c.kind), definition: String(c.definition) })),
        }));
        const text = tables
          .map((t) => `${t.table}(${t.columns.map((c) => c.name).join(", ")}) | ${t.constraints.map((c) => `${c.kind}: ${c.definition}`).join("; ")}`)
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: { tables } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ---- answer_business_question -----------------------------------------------
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answers one of ten fixed sales questions for the signed-in user's company: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, slowest_products, customers_without_orders, orders_by_weekday, price_history. Pick the closest question name; you cannot run your own SQL. Revenue means quantity times the price on the day of the sale. Use `limit` for the questions that rank things (top_products, best_customers, slowest_products, customers_without_orders, price_history). If no question fits, say so instead of guessing.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        limit: z.number().int().min(1).max(50).default(10).describe("Rows to return for ranking questions (1 to 50). Ignored by the others."),
      }),
      outputSchema: z.object({ question: z.string(), title: z.string(), rows: rowsSchema }),
      annotations: READ_ONLY,
    },
    async ({ question, limit }) => {
      const q = QUESTIONS[question];
      try {
        const rows = await sql(q.sql, q.takesLimit ? [orgId, limit] : [orgId]);
        const text = rows.length
          ? `${q.title}:\n` + rows.map((r) => JSON.stringify(r)).join("\n")
          : `${q.title}: no data for your company yet. A company needs sales rows loaded first.`;
        return { content: [{ type: "text", text }], structuredContent: { question, title: q.title, rows } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ---- compare_designs --------------------------------------------------------
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Asks the same question of the old flat spreadsheet and of the normalized (3NF) tables, and reports where the answers differ, plus the anomalies the flat design allows (a customer with two cities, a product with two prices, several products in one cell, customers the sheet cannot hold). Use it when the user asks why the spreadsheet was a problem, or why we normalized.",
      inputSchema: z.object({
        question: z.enum(FLAT_QUESTION_NAMES).describe("Which question to run against both designs."),
        limit: z.number().int().min(1).max(50).default(10).describe("Rows to return for ranking questions (1 to 50)."),
      }),
      outputSchema: z.object({
        question: z.string(),
        normalized: rowsSchema,
        flat: rowsSchema,
        onlyInNormalized: rowsSchema,
        onlyInFlat: rowsSchema,
        anomalies: z.object({
          customersWithSeveralCities: rowsSchema,
          productsWithSeveralPrices: rowsSchema,
          rowsWithSeveralProductsInOneCell: z.number(),
          customersMissingFromSheet: rowsSchema,
          customersKnownFromOneRow: rowsSchema,
        }),
      }),
      annotations: READ_ONLY,
    },
    async ({ question, limit }) => {
      const flatName: FlatQuestionName = question;
      const q = QUESTIONS[flatName];
      const flatTakesLimit = q.takesLimit;
      try {
        const normalized = await sql(q.sql, q.takesLimit ? [orgId, limit] : [orgId]);
        const flat = await sql(FLAT_QUESTIONS[flatName], flatTakesLimit ? [orgId, limit] : [orgId]);
        const key = (r: Row) => JSON.stringify(r);
        const normalizedKeys = new Set(normalized.map(key));
        const flatKeys = new Set(flat.map(key));
        const onlyInNormalized = normalized.filter((r) => !flatKeys.has(key(r)));
        const onlyInFlat = flat.filter((r) => !normalizedKeys.has(key(r)));

        const cities = await sql(ANOMALY_QUERIES.customersWithSeveralCities, [orgId]);
        const prices = await sql(ANOMALY_QUERIES.productsWithSeveralPrices, [orgId]);
        const cells = await sql(ANOMALY_QUERIES.rowsWithSeveralProductsInOneCell, [orgId]);
        const missing = await sql(ANOMALY_QUERIES.customersMissingFromSheet, [orgId]);
        const oneRow = await sql(ANOMALY_QUERIES.customersKnownFromOneRow, [orgId]);
        const anomalies = {
          customersWithSeveralCities: cities,
          productsWithSeveralPrices: prices,
          rowsWithSeveralProductsInOneCell: Number(cells[0]?.n ?? 0),
          customersMissingFromSheet: missing,
          customersKnownFromOneRow: oneRow,
        };
        const text =
          `Question: ${q.title}. Normalized rows: ${normalized.length}, flat rows: ${flat.length}. ` +
          `Rows only in the flat answer: ${onlyInFlat.length}. Rows only in the normalized answer: ${onlyInNormalized.length}. ` +
          `Anomalies: ${cities.length} customer(s) with several cities, ${prices.length} product(s) with several prices, ` +
          `${anomalies.rowsWithSeveralProductsInOneCell} row(s) with several products in one cell (the flat answer uses the cleaned 1NF copy), ` +
          `${missing.length} customer(s) the sheet cannot hold.`;
        return {
          content: [{ type: "text", text }],
          structuredContent: { question, normalized, flat, onlyInNormalized, onlyInFlat, anomalies },
        };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ---- list_company_members (from step 4) -------------------------------------
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company with their role (admin or member). Only company admins may use it; members get a clear 403-style error. Takes no input: the company comes from the sign-in, not from an argument.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      // The role was read from the database for THIS request, not from the token.
      if (!isAdmin(identity)) {
        return errorResult(
          `403 Forbidden: only company admins can list members. Your role in this company is "${identity.role}". Ask an admin of your company.`,
        );
      }
      const { results } = await db
        .prepare(
          `SELECT u."name" AS name, u."email" AS email, m."role" AS role
             FROM member m JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ?1
            ORDER BY m."createdAt" ASC
            LIMIT 100`,
        )
        .bind(identity.orgId)
        .all<{ name: string; email: string; role: string }>();
      const org = await db.prepare('SELECT "name" AS name FROM organization WHERE "id" = ?1').bind(identity.orgId).first<{ name: string }>();
      const structured = { company: org?.name ?? identity.orgId, members: results };
      return {
        content: [{ type: "text", text: `${structured.company}: ${results.map((m) => `${m.name} <${m.email}> (${m.role})`).join(", ")}` }],
        structuredContent: structured,
      };
    },
  );

  return server;
}

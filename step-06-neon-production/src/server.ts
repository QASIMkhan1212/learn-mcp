import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createOrder, getOrder, listOrders, salesSummary, SUMMARY_GROUPS } from "./data";
import { forTenant, type Connect, type Row, type Sql } from "./db";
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

// Reads never change anything and never reach another system.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** One place to build a recoverable error: say what went wrong and what to do next. */
function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/**
 * Never show database internals to the model or the user, and never write them to the logs
 * either: a Postgres message can quote a row ("Key (email)=(ada@...) already exists") or a
 * host name. We log only the error's kind and its SQLSTATE code, which is enough to debug.
 */
function databaseUnavailable(error: unknown, identity: Identity) {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
  console.error(JSON.stringify({ event: "db_error", requestId: identity.requestId, orgId: identity.orgId, kind: error instanceof Error ? error.name : "unknown", code }));
  return errorResult("The database could not answer right now. Please try again in a moment.");
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

export function createServer(db: D1Database, connect: Connect, identity: Identity): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });
  // The company comes from the verified sign-in. No tool takes it as input.
  const orgId = identity.orgId;
  // Every data access goes through forTenant: one transaction, one company, row-level
  // security on. Reads open the transaction READ ONLY.
  const read = <T>(fn: (sql: Sql) => Promise<T>) => forTenant(connect, orgId, fn, { readOnly: true });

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
        const { columns, constraints } = await read(async (sql) => ({
          columns: await sql(SCHEMA_QUERIES.columns, [wanted]),
          constraints: await sql(SCHEMA_QUERIES.constraints, [wanted]),
        }));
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
        const rows = await read((sql) => sql(q.sql, q.takesLimit ? [orgId, limit] : [orgId]));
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
        const { normalized, flat, cities, prices, cells, missing, oneRow } = await read(async (sql) => ({
          normalized: await sql(q.sql, q.takesLimit ? [orgId, limit] : [orgId]),
          flat: await sql(FLAT_QUESTIONS[flatName], flatTakesLimit ? [orgId, limit] : [orgId]),
          cities: await sql(ANOMALY_QUERIES.customersWithSeveralCities, [orgId]),
          prices: await sql(ANOMALY_QUERIES.productsWithSeveralPrices, [orgId]),
          cells: await sql(ANOMALY_QUERIES.rowsWithSeveralProductsInOneCell, [orgId]),
          missing: await sql(ANOMALY_QUERIES.customersMissingFromSheet, [orgId]),
          oneRow: await sql(ANOMALY_QUERIES.customersKnownFromOneRow, [orgId]),
        }));
        const key = (r: Row) => JSON.stringify(r);
        const normalizedKeys = new Set(normalized.map(key));
        const flatKeys = new Set(flat.map(key));
        const onlyInNormalized = normalized.filter((r) => !flatKeys.has(key(r)));
        const onlyInFlat = flat.filter((r) => !normalizedKeys.has(key(r)));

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

  // ---- list_orders (step 6) ---------------------------------------------------------
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in company's orders, newest first, one row per order with customer, number of lines, units and total. Optional filters: customer_id, product_id (orders containing that product), from and to (YYYY-MM-DD, inclusive). Pages of up to 50: when `nextCursor` is not null, call again with the same filters and `cursor` set to it to get the next page. Find customer and product ids with get_sales_summary.",
      inputSchema: z.object({
        customer_id: z.number().int().positive().optional().describe("Only this customer's orders."),
        product_id: z.number().int().positive().optional().describe("Only orders that contain this product."),
        from: z.iso.date().optional().describe("First order date to include, YYYY-MM-DD."),
        to: z.iso.date().optional().describe("Last order date to include, YYYY-MM-DD."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page (1 to 50)."),
        cursor: z.string().max(200).optional().describe("The nextCursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({ orders: rowsSchema, nextCursor: z.string().nullable() }),
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const result = await read((sql) => listOrders(sql, input));
        if (!result.ok) return errorResult(result.message);
        const text = result.orders.length
          ? `${result.orders.length} order(s), newest first${result.nextCursor ? `. More available: call again with cursor "${result.nextCursor}"` : ". That is the last page"}.\n` +
            result.orders.map((o) => `#${o.order_id} ${o.ordered_at} ${o.customer} (${o.lines} lines, total ${o.total})`).join("\n")
          : "No orders match those filters.";
        return { content: [{ type: "text", text }], structuredContent: { orders: result.orders, nextCursor: result.nextCursor } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ---- get_sales_summary (step 6) ---------------------------------------------------
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals (orders, units, revenue) for the signed-in company, grouped by month (newest first), by product or by customer (biggest revenue first). Optional from and to dates (YYYY-MM-DD). Rows include the product or customer id, which other tools need. Revenue is quantity times the price on the day of the sale. Use it for 'how are we doing' questions and to look up ids.",
      inputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS).describe("What to group by: month, product or customer."),
        from: z.iso.date().optional().describe("First order date to include, YYYY-MM-DD."),
        to: z.iso.date().optional().describe("Last order date to include, YYYY-MM-DD."),
        limit: z.number().int().min(1).max(50).default(12).describe("Maximum groups to return (1 to 50)."),
      }),
      outputSchema: z.object({ group_by: z.string(), rows: rowsSchema }),
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const rows = await read((sql) => salesSummary(sql, input));
        const text = rows.length
          ? `Sales by ${input.group_by}:\n` + rows.map((r) => `${r.label}${r.id === null ? "" : ` (id ${r.id})`}: ${r.orders} orders, ${r.units} units, revenue ${r.revenue}`).join("\n")
          : "No sales match those dates.";
        return { content: [{ type: "text", text }], structuredContent: { group_by: input.group_by, rows } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ---- get_order (step 6) -----------------------------------------------------------
  server.registerTool(
    "get_order",
    {
      title: "Get one order",
      description:
        "Shows one order of the signed-in company with its lines (product, quantity, the price charged and the line total). Use it to confirm an order you just created or to answer a question about one order number. An order number that does not exist and one that belongs to someone else get the same 'not found' answer.",
      inputSchema: z.object({ order_id: z.number().int().positive().describe("The order number, as shown by list_orders.") }),
      outputSchema: z.object({ order: z.record(z.string(), z.unknown()), lines: rowsSchema }),
      annotations: READ_ONLY,
    },
    async ({ order_id }) => {
      try {
        const result = await read((sql) => getOrder(sql, order_id));
        if (!result.ok) return errorResult(result.message);
        const text = `Order #${result.order.order_id} on ${result.order.ordered_at} for ${result.order.customer}:\n` +
          result.lines.map((l) => `${l.quantity} x ${l.product} at ${l.unit_price} = ${l.line_total}`).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { order: result.order, lines: result.lines } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ---- create_order (step 6) --------------------------------------------------------
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new order for one customer in the signed-in company, with 1 to 20 lines (product_id and quantity). The price of each line is the product's current list price, copied onto the order; you cannot set prices. order_date is optional (YYYY-MM-DD, today or earlier; default today). Each call creates a NEW order, so do not repeat a call that succeeded: check with get_order instead. Find customer_id and product_id with get_sales_summary. If an id is unknown the call fails with a message saying which, and nothing is saved.",
      inputSchema: z.object({
        customer_id: z.number().int().positive().describe("The customer's id."),
        order_date: z.iso.date().optional().describe("YYYY-MM-DD, today or earlier. Defaults to today."),
        items: z
          .array(
            z.object({
              product_id: z.number().int().positive().describe("The product's id."),
              quantity: z.number().int().min(1).max(10000).describe("Units, 1 to 10000."),
            }),
          )
          .min(1)
          .max(20)
          .describe("The order lines, one per product."),
      }),
      outputSchema: z.object({ order: z.record(z.string(), z.unknown()), lines: rowsSchema, total: z.number() }),
      // It adds a row but never changes or deletes one. Not idempotent: a repeat adds another order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const today = new Date().toISOString().slice(0, 10);
        const result = await forTenant(connect, orgId, (sql) => createOrder(sql, input, today));
        if (!result.ok) return errorResult(result.message);
        const total = Math.round(result.lines.reduce((sum, l) => sum + Number(l.line_total), 0) * 100) / 100;
        // Log the event, not the rows.
        console.log(JSON.stringify({ event: "order_created", requestId: identity.requestId, orgId, userId: identity.userId, orderId: result.order.order_id, lines: result.lines.length }));
        return {
          content: [{ type: "text", text: `Created order #${result.order.order_id} for ${result.order.customer} on ${result.order.ordered_at}: ${result.lines.length} line(s), total ${total}.` }],
          structuredContent: { order: result.order, lines: result.lines, total },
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

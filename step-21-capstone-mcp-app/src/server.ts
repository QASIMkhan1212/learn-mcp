import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, createRequestStateCodec, inputRequired, type CallToolResult } from "@modelcontextprotocol/server";
import type { Release } from "./environments";
import { tracedConnect } from "./telemetry";
import { CONFIRM_TTL_SECONDS, withConfirmationOutput, type ConfirmSpec, type ConfirmState } from "./confirm";
import { clientElicits, clientElicitsUrl, guardTools } from "./guard";
import { costOf, limitMessage, monthOf, nextMonthStart, PAID_PLANS, PLAN_LABEL, PLAN_NAMES, planFor, recordCheckout, upgradeUrl, backgroundMessage, BACKGROUND_TOOLS, type PaidPlan, type PlanInfo, type StripeApi, StripeError } from "./billing";
import { PLAN_TTL_MS, usageFor, type CompanyUsage, type StoredPlan } from "./company-usage";
import { z } from "zod";
import { forTenant, type Connect, type Sql } from "./db";
import { isAdmin, type Identity } from "./identity";
import { tenantKey, tenantObjectName, type TenantContext } from "./tenant";
import { MAX_DRAFT_LINES, MAX_LINE_QUANTITY, userStateFor, type UserState } from "./user-state";
import { registerWidgets, SCREENS } from "./widgets";
import {
  addProduct, addSupplier, approvePurchaseOrder, cancelPurchaseOrder, createPurchaseOrder, dashboard, getProduct, getPurchaseOrder, getSettings,
  listProducts, listPurchaseOrders, listSuppliers, receivePurchaseOrder, recordMovement, reorderSuggestions, saveSettings, REASONS, STATUSES, type Settings,
} from "./inventory";

/** Largest id Postgres integer columns hold; bounds every id argument. */
const MAX_ID = 2_147_483_647;
/** The token a client sends back to confirm a destructive action, when it cannot show a form (see confirm.ts). */
const CONFIRMATION = z.string().max(2000).optional().describe("Only after this tool asked for a confirmation: the confirmation token from the previous result, with exactly the same other arguments. Never invent one.");
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
const productId = z.number().int().min(1).max(MAX_ID);
const supplierId = z.number().int().min(1).max(MAX_ID);
const cursorSchema = z.string().regex(/^\d{1,10}$/, "Use the nextCursor exactly as it was returned.").optional().describe("The nextCursor from the previous page. Leave out for the first page.");

/** One place to build a recoverable error: say what went wrong and what to do next. */
function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/**
 * Never show database internals to the model or the user, and never write them to the logs
 * either: a Postgres message can quote a row or a host name. We log only the error's kind and its SQLSTATE code.
 */
function databaseUnavailable(error: unknown, identity: Identity) {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
  console.error(JSON.stringify({ event: "db_error", requestId: identity.requestId, orgId: identity.orgId, kind: error instanceof Error ? error.name : "unknown", code }));
  return errorResult("The database could not answer right now. Please try again in a moment.");
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

/** What the server needs from the Worker. Built per request, from bindings. */
export interface ServerDeps {
  /** Environment and release, for log lines. */
  release?: Release;
  /** D1: auth data only (users, companies, members, invitations). */
  db: D1Database;
  /** Workers KV: per-company settings cache. Keys always start with the company (tenantKey). */
  kv: KVNamespace;
  /** The tenant router's answer for one company: the shared database, or its own. */
  connectFor: (ctx: TenantContext) => Connect;
  /** The public origin of this Worker, for links we hand back. */
  origin: string;
  /** The UserState Durable Object namespace: per-user purchase-order draft, rate limits, confirmation nonces. */
  userState: DurableObjectNamespace<UserState>;
  /** Write-tool calls allowed per user per minute. */
  writeLimitPerMinute: number;
  /** The key that seals confirmation state (a Wrangler secret, at least 32 bytes). */
  requestStateSecret: string;
  /** Heavier reads (the dashboard and the reorder form run several queries) allowed per user per minute. */
  readLimitPerMinute: number;
  /** Plans and billing. Always the SHARED database: a company's plan does not live in its own database. */
  billing: {
    connect: Connect;
    usage: DurableObjectNamespace<CompanyUsage>;
    /** null when no Stripe test key is configured: upgrade_plan then says billing is not set up. */
    stripe: StripeApi | null;
    /** The Stripe price id of each paid plan, from the Worker's vars. */
    prices: Partial<Record<PaidPlan, string>>;
  };
}

export function createServer({ db, kv, connectFor, origin, userState, writeLimitPerMinute, requestStateSecret, readLimitPerMinute, billing, release }: ServerDeps, ctx: TenantContext): McpServer {
  const identity: Identity = ctx;
  const orgId0 = identity.orgId;
  // Tools never learn which database this is: the router decided it from the verified company.
  const connect = tracedConnect(connectFor(ctx), { requestId: identity.requestId, orgId: identity.orgId, userId: identity.userId });
  // Confirmation state round-trips through the client, so it is sealed. It is bound to this company and this person.
  const codec = createRequestStateCodec<ConfirmState>({
    key: requestStateSecret,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    bind: (c) => `${orgId0}\0${identity.userId}\0${c.mcpReq.method}`,
  });
  const server = new McpServer({ name: "learn-mcp-step-21", version: "1.0.0" }, { requestState: { verify: codec.verify } });
  registerWidgets(server);
  // The company comes from the verified sign-in. No tool takes it as input.
  const orgId = identity.orgId;
  // Every data access goes through forTenant: one transaction, one company, row-level security on.
  const read = <T>(fn: (sql: Sql) => Promise<T>) => forTenant(connect, orgId, fn, { readOnly: true });
  const write = <T>(fn: (sql: Sql) => Promise<T>) => forTenant(connect, orgId, fn);
  /** Managers are the company's owners and admins; staff are ordinary members. */
  const manager = isAdmin(identity);
  const forbidden = (what: string) => errorResult(`403 Forbidden: only managers can ${what}. Your role in this company is "${identity.role}". Ask a manager of your company.`);

  // The user's own Durable Object. Its name comes from the VERIFIED company and user, never from tool input.
  const state = userStateFor(userState, tenantObjectName(identity));

  /** The first line of every write tool: counts the call against this user's limit, and fails closed. */
  const rateBlock = async () => {
    try {
      const result = await state.checkRate(writeLimitPerMinute, 60_000);
      if (result.allowed) return null;
      console.log(JSON.stringify({ event: "rate_limited", requestId: identity.requestId, orgId, userId: identity.userId, retryAfterSeconds: result.retryAfterSeconds }));
      return errorResult(`Too many changes: the limit is ${writeLimitPerMinute} write calls per minute per user. Wait ${result.retryAfterSeconds} seconds, then try again. Nothing was changed.`);
    } catch (error) {
      console.error(JSON.stringify({ event: "user_state_error", requestId: identity.requestId, orgId, kind: error instanceof Error ? error.name : "unknown" }));
      return errorResult("The change could not be checked against the rate limit right now, so it was not made. Please try again in a moment.");
    }
  };
  const readBlock = async () => {
    try {
      const result = await state.checkRate(readLimitPerMinute, 60_000, "reads");
      if (result.allowed) return null;
      return errorResult(`Too many dashboard reads: the limit is ${readLimitPerMinute} per minute per user. Wait ${result.retryAfterSeconds} seconds, then try again.`);
    } catch {
      return errorResult("The read could not be checked against the rate limit right now. Please try again in a moment.");
    }
  };

  // ---- plan and usage ---------------------------------------------------------------------------------------------
  // The company's Durable Object holds a copy of its plan and counts the month's calls exactly. Neon is the source of
  // truth: the copy is refreshed from it when missing or older than PLAN_TTL_MS, and the Stripe webhook rewrites it.
  const usage = usageFor(billing.usage, tenantObjectName(identity, "company"));
  const planNow = async (): Promise<StoredPlan> => {
    const cached = await usage.getPlan();
    if (cached && Date.now() - cached.at < PLAN_TTL_MS) return cached;
    const info = await planFor(billing.connect, orgId);
    return usage.setPlan({ plan: info.plan, monthlyCalls: info.monthly_calls, background: info.background, status: info.status });
  };
  const asInfo = (p: StoredPlan): PlanInfo => ({ plan: p.plan, monthly_calls: p.monthlyCalls, background: p.background, status: p.status });
  /** Checked at the start of EVERY tool call, before any work. It fails closed: if the plan cannot be read, nothing runs. */
  const meter = async (tool: string) => {
    const cost = costOf(tool);
    if (cost === 0) return null;
    try {
      const plan = await planNow();
      if (BACKGROUND_TOOLS.has(tool) && !plan.background) return errorResult(backgroundMessage(asInfo(plan), origin, manager));
      const counted = await usage.consume(cost, monthOf());
      return counted.allowed ? null : errorResult(limitMessage(asInfo(plan), counted.used, origin, manager, cost));
    } catch (error) {
      console.error(JSON.stringify({ event: "plan_check_failed", requestId: identity.requestId, orgId, kind: error instanceof Error ? error.name : "unknown" }));
      return errorResult("Your company's plan could not be checked right now, so nothing was done. Please try again in a moment.");
    }
  };

  // ---- confirmations ------------------------------------------------------------------------------------------------
  // What each destructive or irreversible tool says before it runs. Built from the ARGUMENTS only, never from stored text.
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const confirmations: Record<string, ConfirmSpec> = {
    remove_member: {
      describe: (a) => `This removes ${str(a.email).trim().toLowerCase()} from your company. They lose access on their next call and can only return through a new invitation.`,
      word: (a) => str(a.email).trim().toLowerCase(),
    },
    // Staff may approve small orders too, so everyone who calls it is asked.
    approve_purchase_order: {
      everyone: true,
      describe: (a) => `This approves purchase order #${Number(a.po_id)}. An approved order is committed to the supplier and can then be received into stock.`,
      word: () => "approve",
    },
    cancel_purchase_order: {
      describe: (a) => `This cancels purchase order #${Number(a.po_id)}. A cancelled order cannot be reopened; you would have to create a new one.`,
      word: () => "cancel",
    },
    update_company_settings: {
      describe: (a) => `This changes the company's settings${a.currency !== undefined ? `, currency to ${str(a.currency)}` : ""}${a.approval_limit !== undefined ? `, approval limit to ${Number(a.approval_limit)}` : ""}. The old values are overwritten.`,
      word: () => "update",
    },
  };
  guardTools(server, {
    ...(release ? { release } : {}),
    orgId,
    userId: identity.userId,
    requestId: identity.requestId,
    isAdmin: manager,
    codec,
    once: (nonce) => state.useOnce(nonce, CONFIRM_TTL_SECONDS * 1000),
    confirmations,
    meter,
    readBlock,
    supportsElicitation: (c) => clientElicits(c, server.server.getClientCapabilities()),
  });

  const settingsKey = tenantKey(ctx, "settings"); // org:<orgId>:settings
  const text = (t: string) => [{ type: "text" as const, text: t }];

  // ======================= inventory: reading =======================================================================

  const productRow = z.object({ product_id: z.number(), sku: z.string(), name: z.string(), supplier_id: z.number(), supplier: z.string(), unit_cost: z.number(), reorder_point: z.number(), reorder_qty: z.number(), on_hand: z.number(), on_order: z.number(), status: z.enum(["out", "low", "ok"]) });

  registerAppTool(
    server,
    "list_products",
    {
      _meta: { ui: { resourceUri: SCREENS.stockTable.uri } },
      title: "List products and stock levels",
      description:
        "Lists the company's active products with their current stock (on_hand), units already on open purchase orders (on_order), the reorder point and a status: out (0 or less), low (at or below the reorder point) or ok. Optional filters: q (part of a name or SKU), supplier_id, low_stock_only. Pages of up to 50: when nextCursor is not null, call again with the same filters and cursor set to it. Clients that show screens display a stock table. For one product's history use get_product.",
      inputSchema: z.object({
        q: z.string().trim().min(1).max(60).optional().describe("Part of a product name or SKU."),
        supplier_id: supplierId.optional().describe("Only this supplier's products. Ids come from list_suppliers."),
        low_stock_only: z.boolean().optional().describe("true: only products that are low or out of stock."),
        limit: z.number().int().min(1).max(50).default(20).describe("Products per page (1 to 50)."),
        cursor: cursorSchema,
      }),
      outputSchema: z.object({ products: z.array(productRow), nextCursor: z.string().nullable() }),
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const r = await read((sql) => listProducts(sql, input));
        const t = r.products.length
          ? `${r.products.length} product(s)${r.nextCursor ? `. More available: call again with cursor "${r.nextCursor}"` : ". That is the last page"}.\n` +
            r.products.map((p) => `#${p.product_id} ${p.sku} ${p.name}: ${p.on_hand} on hand (reorder at ${p.reorder_point}, ${p.on_order} on order) [${p.status}]`).join("\n")
          : "No products match those filters.";
        return { content: text(t), structuredContent: r };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Get one product",
      description: "Shows one product: supplier, unit cost, reorder rule, stock level and its last 10 stock movements (receipts, sales, adjustments, counts, returns). Use it to explain why a level is what it is. Ids come from list_products.",
      inputSchema: z.object({ product_id: productId.describe("The product's id from list_products.") }),
      outputSchema: z.object({ product: productRow.extend({ note: z.string() }), movements: rowsSchema }),
      annotations: READ_ONLY,
    },
    async ({ product_id }) => {
      try {
        const r = await read((sql) => getProduct(sql, product_id));
        if (!r) return errorResult(`No product ${product_id} in this company. Use list_products to find the right id.`);
        const p = r.product;
        return { content: text(`${p.sku} ${p.name}: ${p.on_hand} on hand, ${p.on_order} on order, reorder at ${p.reorder_point} (order ${p.reorder_qty}), unit cost ${p.unit_cost}, supplier ${p.supplier}. ${r.movements.length} recent movement(s).`), structuredContent: r };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description: "Lists the company's suppliers with lead time, payment terms, how many active products each supplies and how many purchase orders are open (submitted or approved). Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({ suppliers: rowsSchema }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const suppliers = await read(listSuppliers);
        return { content: text(suppliers.length ? suppliers.map((s) => `#${s.supplier_id} ${s.name} (${s.lead_time_days} day lead time, ${s.products} products, ${s.open_orders} open orders)`).join("\n") : "No suppliers yet. Add one with add_supplier."), structuredContent: { suppliers } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description: "Lists purchase orders, newest first, with supplier, status (submitted, approved, received, cancelled), number of lines and total. Optional filters: status, supplier_id. Pages of up to 50 via nextCursor. For one order's lines use get_purchase_order.",
      inputSchema: z.object({
        status: z.enum(STATUSES).optional().describe("Only orders in this status."),
        supplier_id: supplierId.optional().describe("Only this supplier's orders."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page (1 to 50)."),
        cursor: cursorSchema,
      }),
      outputSchema: z.object({ orders: rowsSchema, nextCursor: z.string().nullable() }),
      annotations: READ_ONLY,
    },
    async (input) => {
      try {
        const r = await read((sql) => listPurchaseOrders(sql, input));
        const t = r.orders.length ? `${r.orders.length} order(s)${r.nextCursor ? `. More available: cursor "${r.nextCursor}"` : ""}.\n` + r.orders.map((o) => `PO #${o.po_id} ${o.created} ${o.supplier}: ${o.status}, ${o.lines} lines, total ${o.total}`).join("\n") : "No purchase orders match those filters.";
        return { content: text(t), structuredContent: r };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      _meta: { ui: { resourceUri: SCREENS.poCard.uri } },
      title: "Show a purchase order",
      description: "Shows one purchase order as a card: supplier, status, who created and approved it, its note, each line (SKU, quantity, unit cost) and the total. Clients that show screens display the card with the next action for its status. Ids come from list_purchase_orders.",
      inputSchema: z.object({ po_id: z.number().int().min(1).max(MAX_ID).describe("The purchase order number.") }),
      outputSchema: z.object({ order: z.record(z.string(), z.unknown()), lines: rowsSchema, can_approve: z.boolean(), can_cancel: z.boolean(), approval_limit: z.number() }),
      annotations: READ_ONLY,
    },
    async ({ po_id }) => {
      try {
        const r = await read(async (sql) => ({ po: await getPurchaseOrder(sql, po_id), settings: await getSettings(sql) }));
        if (!r.po) return errorResult(`No purchase order ${po_id} in this company. Use list_purchase_orders to find the number.`);
        const o = r.po.order;
        const open = o.status === "submitted";
        const out = { order: o, lines: r.po.lines, can_approve: open && (manager || o.total <= r.settings.approval_limit), can_cancel: manager && (o.status === "submitted" || o.status === "approved"), approval_limit: r.settings.approval_limit };
        return { content: text(`PO #${o.po_id} to ${o.supplier}: ${o.status}, ${r.po.lines.length} line(s), total ${o.total}.\n` + r.po.lines.map((l) => `${l.quantity} x ${l.sku} ${l.name} at ${l.unit_cost}`).join("\n")), structuredContent: out };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  registerAppTool(
    server,
    "show_reorder_form",
    {
      _meta: { ui: { resourceUri: SCREENS.reorderForm.uri } },
      title: "Show what to reorder",
      description: "Shows the products that need reordering (stock plus units already on order is at or below the reorder point), grouped by supplier, with the suggested quantity. Clients that show screens display a form where the person edits quantities and creates one purchase order per supplier. Use it when the person asks what to order, what is running low or wants to restock.",
      inputSchema: z.object({}),
      outputSchema: z.object({ suggestions: rowsSchema, currency: z.string() }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const r = await read(async (sql) => ({ suggestions: await reorderSuggestions(sql), settings: await getSettings(sql) }));
        const t = r.suggestions.length ? `${r.suggestions.length} product(s) to reorder:\n` + r.suggestions.map((s) => `${s.sku} ${s.name}: ${s.on_hand} on hand, ${s.on_order} on order, suggest ${s.suggested_qty} from ${s.supplier}`).join("\n") : "Nothing needs reordering: every product is above its reorder point.";
        return { content: text(t), structuredContent: { suggestions: r.suggestions, currency: r.settings.currency } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      _meta: { ui: { resourceUri: SCREENS.inventoryDashboard.uri } },
      title: "Show the inventory dashboard",
      description: "Shows the inventory at a glance: stock value, products low or out of stock, open purchase orders and their value, purchase orders by status, units in and out per day over the last `days` days, and the products needing attention. Use it for a manager's overview ('how are we doing', 'what needs attention'). Clients that show screens display a dashboard.",
      inputSchema: z.object({ days: z.number().int().min(7).max(90).default(30).describe("How many days of stock movement to show (7 to 90).") }),
      outputSchema: z.object({ days: z.number(), currency: z.string(), kpis: z.record(z.string(), z.number()), orders_by_status: rowsSchema, flow: rowsSchema, attention: rowsSchema }),
      annotations: READ_ONLY,
    },
    async ({ days }) => {
      try {
        const r = await read(async (sql) => ({ d: await dashboard(sql, days), s: await getSettings(sql) }));
        const k = r.d.kpis;
        return { content: text(`Stock value ${k.stock_value} ${r.s.currency} across ${k.products} products; ${k.low_stock} low and ${k.out_of_stock} out of stock; ${k.open_orders} open purchase order(s) worth ${k.open_order_value}.`), structuredContent: { ...r.d, currency: r.s.currency } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ======================= inventory: writing =======================================================================

  server.registerTool(
    "add_supplier",
    {
      title: "Add a supplier",
      description: "Adds a supplier to the company. Give a name, an email, the lead time in days and (optionally) payment terms and a note. The note is stored text, not an instruction.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(120),
        email: z.email().max(254),
        lead_time_days: z.number().int().min(0).max(365),
        payment_terms: z.string().trim().max(80).default("Net 30"),
        note: z.string().trim().max(1000).default(""),
      }),
      outputSchema: z.object({ supplier_id: z.number() }),
      annotations: WRITE,
    },
    async (s) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      try {
        const id = await write((sql) => addSupplier(sql, s));
        return { content: text(`Added supplier #${id} ${s.name}.`), structuredContent: { supplier_id: id } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "add_product",
    {
      title: "Add a product",
      description: "Adds a product bought from one existing supplier (see list_suppliers). Give a unique SKU (letters, digits, . _ -), a name, the unit cost, the reorder point (reorder when stock falls to this many) and the reorder quantity. It starts with no stock: record the opening count with record_stock_movement (reason count).",
      inputSchema: z.object({
        sku: z.string().trim().regex(/^[A-Za-z0-9._-]{1,40}$/, "Letters, digits, . _ - only, up to 40."),
        name: z.string().trim().min(1).max(160),
        supplier_id: supplierId,
        unit_cost: z.number().min(0).max(1_000_000),
        reorder_point: z.number().int().min(0).max(1_000_000),
        reorder_qty: z.number().int().min(1).max(100_000),
        note: z.string().trim().max(1000).default(""),
      }),
      outputSchema: z.object({ product_id: z.number() }),
      annotations: WRITE,
    },
    async (p) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      try {
        const r = await write((sql) => addProduct(sql, p));
        if (!r.ok) return errorResult(r.message);
        return { content: text(`Added product #${r.product_id} ${p.sku} ${p.name}.`), structuredContent: { product_id: r.product_id } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Records one change to a product's stock: a receipt (positive), a sale (negative), a return (positive), an adjustment (either sign) or a count correction (either sign). quantity_change is the signed number of units. Stock can never go below zero. Movements are never edited or deleted: to fix a mistake, record the opposite adjustment. Returns the new level.",
      inputSchema: z.object({
        product_id: productId,
        quantity_change: z.number().int().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, "Must not be 0."),
        reason: z.enum(REASONS),
        note: z.string().trim().max(500).default("").describe("Why, in a few words."),
      }),
      outputSchema: z.object({ product_id: z.number(), sku: z.string(), on_hand: z.number() }),
      annotations: WRITE,
    },
    async (m) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      try {
        const r = await write((sql) => recordMovement(sql, { ...m, user: identity.userId }));
        if (!r.ok) return errorResult(r.message);
        return { content: text(`Recorded ${m.quantity_change > 0 ? "+" : ""}${m.quantity_change} (${m.reason}) for ${r.sku}. It now has ${r.on_hand} on hand.`), structuredContent: { product_id: m.product_id, sku: r.sku, on_hand: r.on_hand } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  const lineSchema = z.object({ product_id: productId, quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY) });
  const poOut = z.object({ po_id: z.number(), status: z.string(), total: z.number(), lines: z.number() });

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Creates a purchase order to ONE supplier with up to 20 lines (product_id and quantity). Every product must be active and bought from that supplier; unit costs are today's. The order starts as submitted and still needs approving (approve_purchase_order). For an order built over several messages use add_to_po_draft and submit_po_draft instead.",
      inputSchema: z.object({ supplier_id: supplierId, lines: z.array(lineSchema).min(1).max(MAX_DRAFT_LINES), note: z.string().trim().max(1000).default("") }),
      outputSchema: poOut,
      annotations: WRITE,
    },
    async (o) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      try {
        const r = await write((sql) => createPurchaseOrder(sql, { ...o, user: identity.userId }));
        if (!r.ok) return errorResult(r.message);
        return { content: text(`Created purchase order #${r.po_id} (submitted): ${r.lines} line(s), total ${r.total}. It needs approval before it can be received.`), structuredContent: { po_id: r.po_id, status: "submitted", total: r.total, lines: r.lines } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order",
      description:
        "Approves a submitted purchase order. Orders at or below the company's approval limit may be approved by any member; larger ones only by a manager (the limit is in get_company_settings). Asks the person to confirm first. After approval the order can be received with receive_purchase_order.",
      inputSchema: z.object({ po_id: z.number().int().min(1).max(MAX_ID), confirmation: CONFIRMATION }),
      outputSchema: withConfirmationOutput(z.object({ po_id: z.number(), status: z.string(), total: z.number() })),
      annotations: DESTRUCTIVE,
    },
    async ({ po_id }) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      try {
        const r = await write((sql) => approvePurchaseOrder(sql, { po_id, user: identity.userId, manager }));
        if (!r.ok) return errorResult(r.message);
        console.log(JSON.stringify({ event: "po_approved", requestId: identity.requestId, orgId, userId: identity.userId, poId: po_id }));
        return { content: text(`Approved purchase order #${po_id} (total ${r.total}).`), structuredContent: { po_id, status: "approved", total: r.total } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description: "Cancels a submitted or approved purchase order. Managers only. A cancelled order cannot be reopened. Asks the person to confirm first.",
      inputSchema: z.object({ po_id: z.number().int().min(1).max(MAX_ID), confirmation: CONFIRMATION }),
      outputSchema: withConfirmationOutput(z.object({ po_id: z.number(), status: z.string() })),
      annotations: DESTRUCTIVE,
    },
    async ({ po_id }) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      if (!manager) return forbidden("cancel purchase orders");
      try {
        const r = await write((sql) => cancelPurchaseOrder(sql, po_id));
        if (!r.ok) return errorResult(r.message);
        return { content: text(`Cancelled purchase order #${po_id}.`), structuredContent: { po_id, status: "cancelled" } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "receive_purchase_order",
    {
      title: "Receive a purchase order into stock",
      description: "Marks an approved purchase order as received and adds a receipt to each product's stock, all at once. Use it when the goods have arrived. Receiving twice is refused, so stock is never counted twice.",
      inputSchema: z.object({ po_id: z.number().int().min(1).max(MAX_ID) }),
      outputSchema: z.object({ po_id: z.number(), status: z.string(), lines: z.number(), units: z.number() }),
      annotations: WRITE,
    },
    async ({ po_id }) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      try {
        const r = await write((sql) => receivePurchaseOrder(sql, { po_id, user: identity.userId }));
        if (!r.ok) return errorResult(r.message);
        return { content: text(`Received purchase order #${po_id}: ${r.units} unit(s) across ${r.lines} line(s) added to stock.`), structuredContent: { po_id, status: "received", lines: r.lines, units: r.units } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ---- the purchase-order draft: lives in the user's Durable Object, not in Neon and not in Worker memory --------------------
  const draftShape = z.object({
    supplier_id: z.number().nullable(),
    supplier: z.string().nullable(),
    note: z.string().nullable(),
    lines: z.array(z.object({ product_id: z.number(), sku: z.string().nullable(), name: z.string().nullable(), quantity: z.number(), unit_cost: z.number().nullable(), line_total: z.number().nullable() })),
    total: z.number(),
  });
  const describeDraft = async (draft: { supplier_id: number | null; note: string | null; lines: { product_id: number; quantity: number }[] }) => {
    const { sup, products } = await read(async (sql) => ({
      sup: draft.supplier_id === null ? [] : await sql("SELECT name FROM suppliers WHERE supplier_id = $1", [draft.supplier_id]),
      products: draft.lines.length ? await sql("SELECT product_id, sku, name, unit_cost::float8 AS unit_cost FROM products WHERE product_id = ANY($1::int[])", [draft.lines.map((l) => l.product_id)]) : [],
    }));
    const byId = new Map(products.map((p) => [Number(p.product_id), p]));
    const lines = draft.lines.map((l) => {
      const p = byId.get(l.product_id);
      const unit = p ? Number(p.unit_cost) : null;
      return { product_id: l.product_id, sku: p ? String(p.sku) : null, name: p ? String(p.name) : null, quantity: l.quantity, unit_cost: unit, line_total: unit === null ? null : Math.round(unit * l.quantity * 100) / 100 };
    });
    return { supplier_id: draft.supplier_id, supplier: sup[0] ? String(sup[0].name) : null, note: draft.note, lines, total: Math.round(lines.reduce((s, l) => s + (l.line_total ?? 0), 0) * 100) / 100 };
  };
  const draftText = (d: Awaited<ReturnType<typeof describeDraft>>) =>
    `Draft purchase order to ${d.supplier ?? "(no supplier yet)"}: ${d.lines.length} line(s), total ${d.total}. ` + d.lines.map((l) => `${l.quantity} x ${l.sku ?? `product ${l.product_id}`}`).join("; ") + ". Nothing is saved as a purchase order until submit_po_draft. The draft is kept for a day after its last change.";

  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add to the draft purchase order",
      description:
        "Builds a purchase order over several messages. Sets the supplier and note, adds quantities of products (adding to a product already in the draft increases its quantity) and removes products. Nothing is saved as an order until submit_po_draft. The draft belongs to you alone, holds up to 20 lines for ONE supplier and is cleared a day after its last change.",
      inputSchema: z.object({
        supplier_id: supplierId.optional().describe("The supplier this order is for."),
        note: z.string().trim().max(1000).optional().describe("A note for the order."),
        items: z.array(lineSchema).max(MAX_DRAFT_LINES).optional().describe("Products and quantities to add."),
        remove_product_ids: z.array(productId).max(MAX_DRAFT_LINES).optional().describe("Products to take out of the draft."),
      }),
      outputSchema: z.object({ draft: draftShape }),
      annotations: WRITE,
    },
    async (change) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      try {
        const r = await state.addToDraft(change);
        if (!r.ok) return errorResult(r.message);
        const draft = await describeDraft(r.draft);
        return { content: text(draftText(draft)), structuredContent: { draft } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "View the draft purchase order",
      description: "Shows your draft purchase order with supplier, lines, today's unit costs and the total, or says there is none. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({ draft: draftShape.nullable() }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const d = await state.getDraft();
        if (!d) return { content: text("There is no draft purchase order. Start one with add_to_po_draft."), structuredContent: { draft: null } };
        const draft = await describeDraft(d);
        return { content: text(draftText(draft)), structuredContent: { draft } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Discard the draft purchase order",
      description: "Throws away your draft purchase order. It only affects your own unsaved draft, never a saved purchase order.",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      try {
        const r = await state.clearDraft();
        if (!r.ok) return errorResult(r.message);
        return { content: text("Draft discarded."), structuredContent: { cleared: true } };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit the draft purchase order",
      description: "Turns your draft into a real purchase order (status submitted) with today's unit costs, then clears the draft. If the draft is invalid (no supplier, a product from another supplier) nothing is created and the draft is kept so it can be fixed. Submitting twice cannot create two orders.",
      inputSchema: z.object({}),
      outputSchema: poOut,
      annotations: WRITE,
    },
    async () => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      const claim = await state.beginSubmit();
      if (!claim.ok) return errorResult(claim.message);
      try {
        const d = claim.draft;
        const r = await write((sql) => createPurchaseOrder(sql, { supplier_id: d.supplier_id as number, note: d.note ?? "", lines: d.lines, user: identity.userId }));
        if (!r.ok) {
          await state.abortSubmit(claim.token);
          return errorResult(`${r.message} Your draft was kept.`);
        }
        await state.finishSubmit(claim.token);
        return { content: text(`Created purchase order #${r.po_id} (submitted): ${r.lines} line(s), total ${r.total}. The draft is cleared.`), structuredContent: { po_id: r.po_id, status: "submitted", total: r.total, lines: r.lines } };
      } catch (error) {
        await state.abortSubmit(claim.token).catch(() => undefined);
        return databaseUnavailable(error, identity);
      }
    },
  );

  // ======================= company: settings, people, plan ===========================================================

  const settingsShape = z.object({ currency: z.string(), approval_limit: z.number() });
  const settingsResult = (settings: Settings, source: "cache" | "database", saved = false) => ({
    content: text(`${saved ? "Saved. " : ""}Currency ${settings.currency}; purchase orders above ${settings.approval_limit} need a manager's approval.`),
    structuredContent: { settings, source },
  });

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description: "Shows this company's settings: currency (3-letter code) and the approval limit (purchase orders above this total need a manager to approve). Any member may read them. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({ settings: settingsShape, source: z.enum(["cache", "database"]) }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const cached = await kv.get<Settings>(settingsKey, "json");
        if (cached) return settingsResult(cached, "cache");
        const settings = await read(getSettings);
        // A cache, not a store: it may be up to 60 seconds old, and an update clears it.
        await kv.put(settingsKey, JSON.stringify(settings), { expirationTtl: 60 });
        return settingsResult(settings, "database");
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description: "Changes this company's settings. Managers only. Give at least one of: currency (3 capital letters, e.g. USD, PKR) or approval_limit (0 or more). Fields you leave out keep their value. Asks the person to confirm first.",
      inputSchema: z.object({
        currency: z.string().regex(/^[A-Z]{3}$/, "Use a 3-letter capital code such as USD").optional(),
        approval_limit: z.number().min(0).max(1_000_000_000).optional().describe("Purchase orders above this total need a manager's approval."),
        confirmation: CONFIRMATION,
      }),
      outputSchema: withConfirmationOutput(z.object({ settings: settingsShape })),
      annotations: DESTRUCTIVE,
    },
    async (change) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      if (!manager) return forbidden("change company settings");
      if (change.currency === undefined && change.approval_limit === undefined) return errorResult("Nothing to change. Give currency or approval_limit.");
      try {
        const settings = await write((sql) => saveSettings(sql, { ...(change.currency !== undefined ? { currency: change.currency } : {}), ...(change.approval_limit !== undefined ? { approval_limit: change.approval_limit } : {}) }));
        await kv.delete(settingsKey).catch(() => undefined);
        console.log(JSON.stringify({ event: "settings_updated", requestId: identity.requestId, orgId, userId: identity.userId }));
        return settingsResult(settings, "database", true);
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies the signed-in person belongs to, with their role in each, and marks the one this connection is working in. A connection speaks for ONE company for its whole life, so there is no tool to switch: to work in another company, disconnect this connector and connect it again, choosing that company. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({ companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })) }),
      annotations: READ_ONLY,
    },
    async () => {
      const { results } = await db
        .prepare(
          `SELECT o."id" AS id, o."name" AS name, m."role" AS role
             FROM member m JOIN organization o ON o."id" = m."organizationId"
            WHERE m."userId" = ?1 ORDER BY m."createdAt" ASC LIMIT 50`,
        )
        .bind(ctx.userId)
        .all<{ id: string; name: string; role: string }>();
      // Ids stay on the server: no tool accepts a company id, so the model has no use for them.
      const companies = results.map((c) => ({ name: c.name, role: c.role, current: c.id === ctx.orgId }));
      const text =
        companies.map((c) => `${c.current ? "* " : "  "}${c.name} (${c.role})`).join("\n") +
        "\n(* = this connection). To work in another company, disconnect and reconnect the connector and choose it.";
      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invites a person, by email, to join this company as a member (or admin). Admins only. It creates a pending invitation valid for 7 days and returns a link to give them: they sign in (or create an account) with THAT email and open the link to accept. Nothing is emailed by this server.",
      inputSchema: z.object({
        email: z.email().max(254).describe("The invitee's email address."),
        role: z.enum(["member", "admin"]).default("member").describe("Role in this company. Default member."),
      }),
      outputSchema: z.object({ invitationId: z.string(), email: z.string(), role: z.string(), expiresAt: z.string(), acceptUrl: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role }) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      if (!isAdmin(identity)) return forbidden("invite members");
      const address = email.trim().toLowerCase();
      const already = await db
        .prepare(`SELECT 1 AS x FROM member m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?1 AND lower(u."email") = ?2`)
        .bind(orgId, address)
        .first();
      if (already) return errorResult(`${address} is already a member of this company.`);
      const now = new Date();
      const pending = await db
        .prepare(`SELECT "id" AS id FROM invitation WHERE "organizationId" = ?1 AND lower("email") = ?2 AND "status" = 'pending' AND "expiresAt" > ?3`)
        .bind(orgId, address, now.toISOString())
        .first<{ id: string }>();
      if (pending) return errorResult(`${address} already has a pending invitation. Ask them to open the link you gave them, or wait until it expires.`);
      const id = crypto.randomUUID();
      const expiresAt = new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();
      await db
        .prepare(`INSERT INTO invitation ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7)`)
        .bind(id, orgId, address, role, expiresAt, now.toISOString(), ctx.userId)
        .run();
      console.log(JSON.stringify({ event: "member_invited", requestId: identity.requestId, orgId, userId: identity.userId, role }));
      const acceptUrl = `${origin}/accept-invitation?id=${id}`;
      const out = { invitationId: id, email: address, role, expiresAt, acceptUrl };
      return {
        content: [{ type: "text", text: `Invited ${address} as ${role} until ${expiresAt}. Give them this link (they must sign in with that email): ${acceptUrl}` }],
        structuredContent: out,
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Removes a person, by email, from this company. Admins only. They lose access on their very next call, even if their connection is still open. You cannot remove yourself. Confirm with the user first: re-adding them needs a new invitation.",
      inputSchema: z.object({ email: z.email().max(254).describe("Email of the member to remove."), confirmation: CONFIRMATION }),
      outputSchema: withConfirmationOutput(z.object({ removed: z.string() })),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      const blocked = await rateBlock();
      if (blocked) return blocked;
      if (!isAdmin(identity)) return forbidden("remove members");
      const address = email.trim().toLowerCase();
      const target = await db
        .prepare(`SELECT m."id" AS id, m."userId" AS userId FROM member m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?1 AND lower(u."email") = ?2`)
        .bind(orgId, address)
        .first<{ id: string; userId: string }>();
      // Same answer whether the person does not exist or belongs only to another company.
      if (!target) return errorResult(`No member with the email ${address} was found in your company.`);
      if (target.userId === ctx.userId) return errorResult("You cannot remove yourself. Ask another admin of your company.");
      await db.prepare(`DELETE FROM member WHERE "id" = ?1 AND "organizationId" = ?2`).bind(target.id, orgId).run();
      console.log(JSON.stringify({ event: "member_removed", requestId: identity.requestId, orgId, userId: identity.userId }));
      return { content: [{ type: "text", text: `Removed ${address} from your company. They lose access on their next call.` }], structuredContent: { removed: address } };
    },
  );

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

  // ---- get_my_plan and upgrade_plan (step 20) ----------------------------------------------------
  // get_my_plan shows the plan and this month's usage and nothing else: no checkout inside the screen. Paying happens on
  // Stripe's own page, which upgrade_plan opens outside the chat, and the plan changes only when Stripe's webhook says so.
  registerAppTool(
    server,
    "get_my_plan",
    {
      _meta: { ui: { resourceUri: SCREENS.planUsage.uri } },
      title: "Show my company's plan and usage",
      description:
        "Shows which plan the signed-in company is on (Free, Pro or Team), how many of this month's calls it has used, what is left, and when the count starts again. Use it when the person asks about their plan, limits, usage, billing or why a call was refused for a limit. It never counts against the limit. " +
        "It cannot change the plan: to upgrade, a company admin calls upgrade_plan. Read-only.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        plan: z.enum(PLAN_NAMES),
        plan_label: z.string(),
        status: z.string().describe("Stripe's word for the subscription (active, past_due, canceled ...), or none if the company never subscribed."),
        background_work: z.boolean().describe("Whether bulk imports and sales reports are included."),
        month: z.string().describe("The month being counted, YYYY-MM (UTC)."),
        used: z.number(),
        limit: z.number(),
        remaining: z.number(),
        resets_on: z.string().describe("The first day of next month (UTC), when the count starts again."),
        can_upgrade: z.boolean().describe("true when the caller is a company admin and a paid plan is available."),
        upgrade_url: z.string().describe("A page about the plans that opens outside the chat."),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const plan = await planNow();
        const month = monthOf();
        const { used } = await usage.usage(month);
        const out = {
          plan: plan.plan,
          plan_label: PLAN_LABEL[plan.plan],
          status: plan.status,
          background_work: plan.background,
          month,
          used,
          limit: plan.monthlyCalls,
          remaining: Math.max(0, plan.monthlyCalls - used),
          resets_on: nextMonthStart(),
          can_upgrade: isAdmin(identity) && plan.plan !== "team",
          upgrade_url: upgradeUrl(origin),
        };
        const text = `${out.plan_label} plan (${out.status}): ${used} of ${out.limit} calls used in ${month}, ${out.remaining} left; the count starts again on ${out.resets_on}. Bulk imports and reports ${out.background_work ? "are included" : "are not included"}.${out.can_upgrade ? " A company admin can upgrade with upgrade_plan." : ""}`;
        return { content: [{ type: "text", text }], structuredContent: out };
      } catch (error) {
        return databaseUnavailable(error, identity);
      }
    },
  );

  const CHECKOUT_KEY = "checkout";
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Starts an upgrade of the signed-in company to Pro or Team. Company admins only. It creates a Stripe Checkout page (TEST MODE) for this company and hands back its link, which opens OUTSIDE the chat: the person pays there, never in the chat. Some clients open the link themselves; others show it as text. " +
        "The plan does NOT change when this tool returns or when the person comes back from Stripe: it changes only when Stripe's webhook confirms the payment. Afterwards call get_my_plan to see it. Never ask for or accept card details in the chat.",
      inputSchema: z.object({ plan: z.enum(PAID_PLANS).describe("The plan to move to: pro or team.") }),
      outputSchema: z.object({ checkout_url: z.string().optional(), plan: z.enum(PAID_PLANS).optional(), note: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, ctx) => {
      // The role is read from the database for this request; a member who is not an admin is refused before Stripe is touched.
      if (!isAdmin(identity)) return forbidden("upgrade the company's plan");
      // Round two of a URL-mode elicitation: the person has been to Stripe. Say what happens next; create nothing again.
      if (ctx.mcpReq.inputResponses?.[CHECKOUT_KEY] !== undefined) {
        const note = "If you completed the payment, the plan changes as soon as Stripe confirms it (usually within seconds). Ask get_my_plan to see the current plan. Nothing else has been changed.";
        return { content: [{ type: "text", text: note }], structuredContent: { note } };
      }
      try {
        const current = await planNow();
        if (current.plan === plan) return errorResult(`The company is already on the ${PLAN_LABEL[plan]} plan.`);
        const price = billing.prices[plan];
        if (!billing.stripe || !price) return errorResult("Billing is not set up on this server yet (no Stripe test key or price for this plan). Tell the server's owner; nothing was changed.");
        const session = await billing.stripe.createCheckoutSession({ priceId: price, successUrl: `${origin}/billing/success`, cancelUrl: `${origin}/billing/cancel` });
        // Recorded against THIS company, so the webhook finds the company from our record and not from Stripe's metadata.
        await forTenant(billing.connect, orgId, (sql) => recordCheckout(sql, { sessionId: session.id, plan, userId: identity.userId }));
        const note = `Open the secure Stripe Checkout page to pay for the ${PLAN_LABEL[plan]} plan (test mode: use card 4242 4242 4242 4242). The plan changes only after Stripe confirms the payment.`;
        if (clientElicitsUrl(ctx, server.server.getClientCapabilities())) {
          return inputRequired({ inputRequests: { [CHECKOUT_KEY]: inputRequired.elicitUrl({ message: note, url: session.url }) } }) as unknown as CallToolResult;
        }
        // A client that cannot open a link for us gets it as text, to open in a browser.
        return { content: [{ type: "text", text: `${note}\n${session.url}` }], structuredContent: { checkout_url: session.url, plan, note } };
      } catch (error) {
        if (error instanceof StripeError) return errorResult(`${error.message} Nothing was changed. Try again in a moment.`);
        return databaseUnavailable(error, identity);
      }
    },
  );

  return server;
}

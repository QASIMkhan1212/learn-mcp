// Business events (step 15): what they are, how they are recorded, and how they are read.
//
// An event is written to the `events` table IN THE SAME TRANSACTION as the change it describes (an
// "outbox"), so it exists if and only if the change was saved. After the commit, a message goes on the
// events queue so webhook subscribers hear about it, and anyone can read it by polling or with the
// list_recent_events tool. Every function here runs inside forTenant, so row-level security keeps each
// company to its own events.
import { z } from "zod";
import type { Row, Sql } from "./db";
import { TenantEnvelope } from "./tenant";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const EVENTS_QUEUE_NAME = "stockroom-events";

// ---- the catalog ---------------------------------------------------------------------------------
// Each event has a name, a schema for its payload and a schema for the arguments a subscriber may give.
// Changes must only ever ADD optional fields: a subscriber written today has to keep working. A breaking
// change gets a new event name.

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];
export const isEventName = (name: string): name is EventName => (EVENT_NAMES as readonly string[]).includes(name);

/** Arguments to subscribe with: none yet (a company hears every event of that name). */
const noArguments = { type: "object", properties: {}, additionalProperties: false } as const;

export const EVENT_CATALOG = [
  {
    name: "order.created",
    description: "An order was saved. Carries the order number, its total and the customer's name, never a person's contact details. Read the full order with get_order.",
    delivery: ["poll", "webhook"],
    inputSchema: noArguments,
    payloadSchema: {
      type: "object",
      properties: {
        orderId: { type: "integer" },
        customerId: { type: "integer" },
        customer: { type: "string", description: "The customer's name as it appears on the order." },
        orderedAt: { type: "string", description: "YYYY-MM-DD" },
        lines: { type: "integer" },
        total: { type: "number" },
      },
      required: ["orderId", "customerId", "customer", "orderedAt", "lines", "total"],
    },
  },
  {
    name: "sales.threshold_reached",
    description: "A month's sales reached the company's sales threshold (set with update_company_settings). Sent once per month and threshold.",
    delivery: ["poll", "webhook"],
    inputSchema: noArguments,
    payloadSchema: {
      type: "object",
      properties: { month: { type: "string", description: "YYYY-MM" }, total: { type: "number" }, threshold: { type: "number" } },
      required: ["month", "total", "threshold"],
    },
  },
] as const;

// ---- cursors -------------------------------------------------------------------------------------
// A cursor is opaque to the client: it only gives back what it was given. Inside it is the position
// in the stream.

export const encodeCursor = (seq: string | number | bigint): string => btoa(`c1:${seq}`).replaceAll("=", "");
export function decodeCursor(cursor: string): string | null {
  try {
    const text = atob(cursor);
    const m = /^c1:(\d{1,18})$/.exec(text);
    return m ? (m[1] as string) : null;
  } catch {
    return null;
  }
}

// ---- the queue message ---------------------------------------------------------------------------

/** What goes on the events queue: the tenant envelope and which event, never the payload itself. */
export const EventMessage = z.object({ envelope: TenantEnvelope, eventId: z.string().min(1).max(128) });
export type EventMessage = z.infer<typeof EventMessage>;

// ---- events as clients see them -------------------------------------------------------------------

export interface EventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string;
}

const iso = (value: unknown): string => new Date(value as string | number | Date).toISOString();
const parseData = (value: unknown): Record<string, unknown> => (typeof value === "string" ? (JSON.parse(value) as Record<string, unknown>) : (value as Record<string, unknown>));

export const toOccurrence = (row: Row): EventOccurrence => ({
  eventId: String(row.event_id),
  name: String(row.name),
  timestamp: iso(row.occurred_at),
  data: parseData(row.data),
  cursor: encodeCursor(String(row.seq)),
});

const COLUMNS = "seq::text AS seq, event_id, name, occurred_at, data";

// ---- recording (inside the transaction that changes the data) --------------------------------------

/** Adds one event. Recording the same event id again changes nothing and returns null. */
export async function recordEvent(sql: Sql, eventId: string, name: EventName, data: Record<string, unknown>, at: Date = new Date()): Promise<string | null> {
  const rows = await sql(
    `INSERT INTO events (org_id, event_id, name, occurred_at, data)
     VALUES (current_setting('app.tenant_id', true), $1, $2, $3::timestamptz, $4::jsonb)
     ON CONFLICT (org_id, event_id) DO NOTHING
     RETURNING event_id`,
    [eventId, name, at.toISOString(), JSON.stringify(data)],
  );
  return rows[0] ? String(rows[0].event_id) : null;
}

export interface SavedOrder {
  order: Row;
  lines: Row[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Records order.created for a saved order, and sales.threshold_reached when this order is the one that
 * takes its month to the company's threshold. Call it in the SAME forTenant transaction as createOrder.
 * Returns the ids of the events that are new, to be put on the queue after the commit.
 *
 * The threshold event's id is built from the month and the threshold, so however many orders arrive at
 * once, it is recorded once. (A threshold of 0 means "off".)
 */
export async function recordOrderEvents(sql: Sql, saved: SavedOrder, threshold: number, at: Date = new Date()): Promise<string[]> {
  const orderId = Number(saved.order.order_id);
  const total = round2(saved.lines.reduce((sum, l) => sum + Number(l.line_total), 0));
  const orderedAt = String(saved.order.ordered_at).slice(0, 10);
  const made: string[] = [];
  const first = await recordEvent(
    sql,
    `evt_order_created_${orderId}`,
    "order.created",
    { orderId, customerId: Number(saved.order.customer_id), customer: String(saved.order.customer), orderedAt, lines: saved.lines.length, total },
    at,
  );
  if (first) made.push(first);

  if (threshold > 0) {
    const month = orderedAt.slice(0, 7);
    const rows = await sql(
      `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS total
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.ordered_at >= $1::date AND o.ordered_at < ($1::date + interval '1 month')`,
      [`${month}-01`],
    );
    const monthTotal = round2(Number(rows[0]?.total ?? 0));
    if (monthTotal >= threshold) {
      const id = await recordEvent(sql, `evt_threshold_${month}_${threshold}`, "sales.threshold_reached", { month, total: monthTotal, threshold }, at);
      if (id) made.push(id);
    }
  }
  return made;
}

// ---- reading ---------------------------------------------------------------------------------------

/** The cursor that means "everything up to now". */
export async function headCursor(sql: Sql): Promise<string> {
  const rows = await sql("SELECT coalesce(max(seq), 0)::text AS head FROM events");
  return encodeCursor(String(rows[0]?.head ?? "0"));
}

export async function getEvent(sql: Sql, eventId: string): Promise<EventOccurrence | null> {
  const rows = await sql(`SELECT ${COLUMNS} FROM events WHERE event_id = $1`, [eventId]);
  return rows[0] ? toOccurrence(rows[0]) : null;
}

export interface PollResult {
  events: EventOccurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
}

/**
 * One poll of one event type. `cursor` is where the last poll ended (null: start from now, returning no
 * events). Events older than `maxAgeMs` are not replayed; if that skips any, `truncated` says so.
 */
export async function pollEvents(sql: Sql, input: { name: EventName; cursor: string | null; maxAgeMs: number; maxEvents: number }, now: Date = new Date()): Promise<PollResult> {
  if (input.cursor === null) return { events: [], cursor: await headCursor(sql), truncated: false, hasMore: false };
  const after = decodeCursor(input.cursor);
  if (after === null) throw new BadCursor();
  const floor = new Date(now.getTime() - input.maxAgeMs).toISOString();
  const rows = await sql(`SELECT ${COLUMNS} FROM events WHERE name = $1 AND seq > $2::bigint AND occurred_at >= $3::timestamptz ORDER BY seq LIMIT $4::int`, [input.name, after, floor, input.maxEvents + 1]);
  const skipped = await sql("SELECT count(*)::int AS n FROM events WHERE name = $1 AND seq > $2::bigint AND occurred_at < $3::timestamptz", [input.name, after, floor]);
  const truncated = Number(skipped[0]?.n ?? 0) > 0;
  const page = rows.slice(0, input.maxEvents).map(toOccurrence);
  const last = page[page.length - 1];
  // With nothing to return, stay where we were, unless events were skipped: then move on to now.
  const cursor = last ? last.cursor : truncated ? await headCursor(sql) : input.cursor;
  return { events: page, cursor, truncated, hasMore: rows.length > input.maxEvents };
}

export class BadCursor extends Error {
  constructor() {
    super("That cursor was not issued by this server. Use the cursor from the last result, or null to start from now.");
  }
}

/**
 * The newest events, oldest first, or (with `after`) the events after a cursor. For clients that cannot
 * subscribe: the same events, asked for with a tool.
 */
export async function recentEvents(sql: Sql, input: { names: readonly EventName[]; after?: string | undefined; limit: number }): Promise<{ events: EventOccurrence[]; cursor: string }> {
  let rows: Row[];
  if (input.after !== undefined) {
    const after = decodeCursor(input.after);
    if (after === null) throw new BadCursor();
    rows = await sql(`SELECT ${COLUMNS} FROM events WHERE name = ANY($1::text[]) AND seq > $2::bigint ORDER BY seq LIMIT $3::int`, [[...input.names], after, input.limit]);
  } else {
    rows = (await sql(`SELECT ${COLUMNS} FROM events WHERE name = ANY($1::text[]) ORDER BY seq DESC LIMIT $2::int`, [[...input.names], input.limit])).reverse();
  }
  const events = rows.map(toOccurrence);
  const last = events[events.length - 1];
  return { events, cursor: last ? last.cursor : (input.after ?? (await headCursor(sql))) };
}

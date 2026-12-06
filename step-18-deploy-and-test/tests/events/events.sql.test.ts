// The events table's SQL on a real Postgres (PGlite): recording is idempotent, the cursor and the age limit
// work, the table is append only, and one company never sees another's events.
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { decodeCursor, encodeCursor, EVENT_NAMES, getEvent, headCursor, pollEvents, recentEvents, recordEvent, recordOrderEvents } from "../../src/events";
import { buildDatabase, MARKER, ORG_A, ORG_B, type TestDatabase } from "../../test/sql/harness";

let db: TestDatabase;
beforeAll(async () => {
  db = await buildDatabase([ORG_A, ORG_B]);
});
const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2], readOnly = false) => forTenant(db.connect, org, fn, { readOnly });
const saved = (id: number, total: number, date = "2040-03-10") => ({ order: { order_id: id, ordered_at: date, customer_id: 1, customer: "Ada Traders" }, lines: [{ line_total: total }] });
const addOrder = async (org: string, id: number, date: string, amount: number) => {
  await db.pg.query("INSERT INTO orders (org_id, order_id, customer_id, ordered_at) VALUES ($1, $2, 1, $3::date)", [org, id, date]);
  await db.pg.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, 1, 1, $3)", [org, id, amount]);
};

describe("recording", () => {
  it("records an event once however many times the same id arrives", async () => {
    expect(await as(ORG_A, (sql) => recordEvent(sql, "evt_once", "order.created", { orderId: 1 }))).toBe("evt_once");
    expect(await as(ORG_A, (sql) => recordEvent(sql, "evt_once", "order.created", { orderId: 1 }))).toBeNull();
    const rows = await db.pg.query("SELECT count(*)::int AS n FROM events WHERE org_id = $1 AND event_id = 'evt_once'", [ORG_A]);
    expect((rows.rows[0] as { n: number }).n).toBe(1);
  });

  it("lets two companies use the same event id, each with its own row", async () => {
    await as(ORG_A, (sql) => recordEvent(sql, "evt_same", "order.created", { who: "a" }));
    await as(ORG_B, (sql) => recordEvent(sql, "evt_same", "order.created", { who: "b" }));
    expect((await as(ORG_A, (sql) => getEvent(sql, "evt_same"), true))?.data).toEqual({ who: "a" });
    expect((await as(ORG_B, (sql) => getEvent(sql, "evt_same"), true))?.data).toEqual({ who: "b" });
  });

  it("rolls the event back with the order when the transaction fails", async () => {
    await expect(
      as(ORG_A, async (sql) => {
        await recordEvent(sql, "evt_rollback", "order.created", {});
        throw new Error("the order failed");
      }),
    ).rejects.toThrow("the order failed");
    expect(await as(ORG_A, (sql) => getEvent(sql, "evt_rollback"), true)).toBeNull();
  });

  it("records order.created, and the threshold event once per month and threshold, from the month's real total", async () => {
    await addOrder(ORG_A, 700001, "2040-03-05", 300);
    const first = await as(ORG_A, (sql) => recordOrderEvents(sql, saved(700001, 300), 500));
    expect(first).toEqual(["evt_order_created_700001"]); // 300 < 500: no threshold yet
    await addOrder(ORG_A, 700002, "2040-03-06", 250);
    const second = await as(ORG_A, (sql) => recordOrderEvents(sql, saved(700002, 250), 500));
    expect(second).toEqual(["evt_order_created_700002", "evt_threshold_2040-03_500"]);
    expect((await as(ORG_A, (sql) => getEvent(sql, "evt_threshold_2040-03_500"), true))?.data).toEqual({ month: "2040-03", total: 550, threshold: 500 });
    await addOrder(ORG_A, 700003, "2040-03-07", 10);
    expect(await as(ORG_A, (sql) => recordOrderEvents(sql, saved(700003, 10), 500))).toEqual(["evt_order_created_700003"]); // not again
    await addOrder(ORG_A, 700004, "2040-04-02", 900); // another month: its own event
    expect(await as(ORG_A, (sql) => recordOrderEvents(sql, saved(700004, 900, "2040-04-02"), 500))).toEqual(["evt_order_created_700004", "evt_threshold_2040-04_500"]);
  });

  it("counts only the company's own orders towards its threshold", async () => {
    await addOrder(ORG_B, 800001, "2041-05-05", 100000);
    await addOrder(ORG_A, 800002, "2041-05-06", 5);
    expect(await as(ORG_A, (sql) => recordOrderEvents(sql, saved(800002, 5, "2041-05-06"), 50))).toEqual(["evt_order_created_800002"]);
  });

  it("refuses an unknown event name and an oversized payload", async () => {
    await expect(as(ORG_A, (sql) => recordEvent(sql, "evt_bad", "invoice.paid" as never, {}))).rejects.toThrow(/check constraint/);
    await expect(as(ORG_A, (sql) => recordEvent(sql, "evt_big", "order.created", { blob: "x".repeat(5000) }))).rejects.toThrow(/check constraint/);
  });
});

describe("reading", () => {
  it("polls from now, then only what is new, and the cursor is the last event's", async () => {
    const start = await as(ORG_A, (sql) => pollEvents(sql, { name: "order.created", cursor: null, maxAgeMs: 60_000, maxEvents: 10 }), true);
    expect(start.events).toEqual([]);
    await as(ORG_A, (sql) => recordEvent(sql, "evt_p1", "order.created", { n: 1 }));
    await as(ORG_A, (sql) => recordEvent(sql, "evt_p2", "order.created", { n: 2 }));
    await as(ORG_A, (sql) => recordEvent(sql, "evt_other_kind", "sales.threshold_reached", {}));
    const next = await as(ORG_A, (sql) => pollEvents(sql, { name: "order.created", cursor: start.cursor, maxAgeMs: 60_000, maxEvents: 10 }), true);
    expect(next.events.map((e) => e.eventId)).toEqual(["evt_p1", "evt_p2"]);
    expect(next.cursor).toBe(next.events[1]?.cursor);
    const again = await as(ORG_A, (sql) => pollEvents(sql, { name: "order.created", cursor: next.cursor, maxAgeMs: 60_000, maxEvents: 10 }), true);
    expect(again).toMatchObject({ events: [], cursor: next.cursor, truncated: false });
  });

  it("pages, and reports events skipped by the age limit", async () => {
    const head = await as(ORG_A, (sql) => headCursor(sql), true);
    for (const id of ["evt_g1", "evt_g2", "evt_g3"]) await as(ORG_A, (sql) => recordEvent(sql, id, "order.created", {}));
    const page = await as(ORG_A, (sql) => pollEvents(sql, { name: "order.created", cursor: head, maxAgeMs: 60_000, maxEvents: 2 }), true);
    expect(page.events).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    await as(ORG_A, (sql) => recordEvent(sql, "evt_old", "order.created", {}, new Date(Date.now() - 3600_000)));
    const skipped = await as(ORG_A, (sql) => pollEvents(sql, { name: "order.created", cursor: head, maxAgeMs: 60_000, maxEvents: 50 }), true);
    expect(skipped.truncated).toBe(true);
  });

  it("returns the latest events oldest first, or those after a cursor", async () => {
    const all = await as(ORG_A, (sql) => recentEvents(sql, { names: EVENT_NAMES, limit: 3 }), true);
    expect(all.events).toHaveLength(3);
    const seqs = all.events.map((e) => Number(decodeCursor(e.cursor)));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const after = await as(ORG_A, (sql) => recentEvents(sql, { names: ["sales.threshold_reached"], after: encodeCursor(0), limit: 50 }), true);
    expect(after.events.every((e) => e.name === "sales.threshold_reached")).toBe(true);
  });

  it("never shows a company another company's events", async () => {
    const mine = await as(ORG_A, (sql) => recentEvents(sql, { names: EVENT_NAMES, limit: 50 }), true);
    expect(JSON.stringify(mine)).not.toContain(MARKER);
    const polled = await as(ORG_A, (sql) => pollEvents(sql, { name: "order.created", cursor: encodeCursor(0), maxAgeMs: 10 * 365 * 24 * 3600 * 1000, maxEvents: 100 }), true);
    expect(JSON.stringify(polled)).not.toContain(MARKER);
    expect(await as(ORG_A, (sql) => getEvent(sql, "evt_b_1"), true)).toBeNull();
    expect(JSON.stringify(await as(ORG_B, (sql) => recentEvents(sql, { names: EVENT_NAMES, limit: 50 }), true))).toContain(MARKER);
  });

  it("is append only for the connector: no update, no delete, no writing for another company", async () => {
    await expect(as(ORG_A, (sql) => sql("UPDATE events SET name = 'order.created'"))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("DELETE FROM events"))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql(`INSERT INTO events (org_id, event_id, name, data) VALUES ('${ORG_B}', 'forged', 'order.created', '{}')`))).rejects.toThrow(/row-level security/);
  });
});

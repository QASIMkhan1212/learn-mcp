// Bulk import on a real Postgres (PGlite): what the database and the SQL do, whatever the queue does.
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { checkRow, failBatch, GAVE_UP, getImportStatus, IMPORT_LIMITS, listImports, parseImportCsv, refuseImport, runImportBatch, startImport, toMessages, type ImportMessage } from "../../src/imports";
import { buildDatabase, MARKER, ORG_A, ORG_B, type TestDatabase } from "../../test/sql/harness";

let db: TestDatabase;
beforeAll(async () => {
  db = await buildDatabase([ORG_A, ORG_B]);
});
const as = <T>(org: string, fn: Parameters<typeof forTenant<T>>[2], readOnly = false) => forTenant(db.connect, org, fn, { readOnly });
const orders = async (org: string) => Number((await db.pg.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org])).rows[0]?.n);
const TODAY = "2026-12-05";
const USER = "user-ada";
const envelope = (orgId = ORG_A, userId = USER) => ({ orgId, userId, requestId: "req-1" });
let counter = 0;
const newId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

/** Starts an import for ORG_A and returns its messages. */
async function begin(csvRows: string[]): Promise<{ id: string; messages: ImportMessage[] }> {
  const csv = `customer_id,order_date,product_id,quantity\n${csvRows.join("\n")}`;
  const parsed = parseImportCsv(csv);
  if (!parsed.ok) throw new Error(parsed.message);
  const id = newId();
  await as(ORG_A, (sql) => startImport(sql, id, USER, parsed.rows.length));
  return { id, messages: toMessages(parsed.rows, envelope(), id) };
}

describe("the CSV rules", () => {
  it("accepts the header in any case, with spaces, a BOM and Windows line ends, and numbers rows by file line", () => {
    const parsed = parseImportCsv("﻿ Customer_ID , order_date,PRODUCT_ID,quantity\r\n\r\n1,,2,3\r\n4,2026-01-02,5,6\r\n");
    expect(parsed).toEqual({ ok: true, rows: [{ row: 3, cells: ["1", "", "2", "3"] }, { row: 4, cells: ["4", "2026-01-02", "5", "6"] }] });
  });
  it("refuses a wrong or missing header, no rows, too many rows, too many bytes", () => {
    expect(parseImportCsv("a,b,c,d\n1,,1,1").ok).toBe(false);
    expect(parseImportCsv("customer_id,order_date,product_id\n1,,1").ok).toBe(false);
    expect(parseImportCsv("").ok).toBe(false);
    expect(parseImportCsv("customer_id,order_date,product_id,quantity\n").ok).toBe(false);
    const many = "customer_id,order_date,product_id,quantity\n" + "1,,1,1\n".repeat(IMPORT_LIMITS.maxRows + 1);
    expect(parseImportCsv(many)).toEqual({ ok: false, message: expect.stringContaining("limit is 500") });
    expect(parseImportCsv("x".repeat(IMPORT_LIMITS.maxBytes + 1)).ok).toBe(false);
    expect(parseImportCsv(`customer_id,order_date,product_id,quantity\n1,,1,${"9".repeat(300)}`).ok).toBe(false);
  });
  it("splits into batches of 50 that all carry the same tenant envelope", () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ row: i + 2, cells: ["1", "", "1", "1"] }));
    const messages = toMessages(rows, envelope(), newId());
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(messages.map((m) => m.batch)).toEqual([1, 2, 3]);
    expect(new Set(messages.map((m) => JSON.stringify(m.envelope))).size).toBe(1);
  });
  it("checks a row with fixed sentences that never repeat the file's text", () => {
    expect(checkRow(["1", "", "2", "3"])).toEqual({ ok: true, customer_id: 1, order_date: undefined, product_id: 2, quantity: 3 });
    for (const cells of [["x'; DROP TABLE orders;--", "", "1", "1"], ["1", "", "-1", "1"], ["1", "", "1", "0"], ["1", "", "1", "10001"], ["1", "2026-02-30", "1", "1"], ["1", "yesterday", "1", "1"], ["1", "", "1"], ["1", "", "1", "1", "1"], ["0", "", "1", "1"]]) {
      const r = checkRow(cells);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).not.toMatch(/DROP|yesterday|2026-02-30/);
    }
  });
});

describe("one batch on Postgres", () => {
  it("creates one order per good row, records bad rows with a reason, and finishes the import", async () => {
    const before = await orders(ORG_A);
    const { id, messages } = await begin(["1,,1,2", "1,2026-11-01,2,5", "abc,,1,1", "99999,,1,1", "1,,99999,1", "1,2999-01-01,1,1"]);
    const result = await as(ORG_A, (sql) => runImportBatch(sql, messages[0]!, TODAY));
    expect(result).toEqual({ outcome: "processed", done: 2, failed: 4, skipped: 0 });
    expect(await orders(ORG_A)).toBe(before + 2);
    const status = await as(ORG_A, (sql) => getImportStatus(sql, id, USER), true);
    expect(status).toMatchObject({ status: "completed", finished: true, total_rows: 6, rows_done: 2, rows_failed: 4, rows_waiting: 0 });
    expect(status?.failed_examples.map((f) => f.row)).toEqual([4, 5, 6, 7]);
    expect(status?.failure_summary.reduce((n, f) => n + f.rows, 0)).toBe(4);
    // The first good row is order lines at today's list price, in the company of the caller.
    const lines = (await db.pg.query("SELECT i.quantity, i.unit_price::float8 AS p, o.ordered_at::text AS d FROM order_items i JOIN orders o USING (org_id, order_id) JOIN import_rows r ON r.order_id = o.order_id AND r.org_id = o.org_id WHERE r.import_id = $1 AND r.row_no = 2", [id])).rows as { quantity: number; p: number; d: string }[];
    expect(lines).toHaveLength(1);
    expect(lines[0]?.quantity).toBe(2);
    expect(lines[0]?.d).toBe(TODAY);
  });

  it("is safe to run twice: a redelivered message creates no second order", async () => {
    const { id, messages } = await begin(["1,,1,1", "1,,2,1", "zzz,,1,1"]);
    await as(ORG_A, (sql) => runImportBatch(sql, messages[0]!, TODAY));
    const afterFirst = await orders(ORG_A);
    const again = await as(ORG_A, (sql) => runImportBatch(sql, messages[0]!, TODAY));
    // The import finished with the first run, so the second finds nothing to do.
    expect(again).toEqual({ outcome: "not_running", status: "completed" });
    expect(await orders(ORG_A)).toBe(afterFirst);
    expect((await as(ORG_A, (sql) => getImportStatus(sql, id, USER), true))?.rows_done).toBe(2);
  });

  it("skips rows that were already recorded when a half-finished import gets the same message again", async () => {
    // 60 rows = two messages. Message 1 runs twice (a redelivery) before message 2 arrives.
    const { id, messages } = await begin(Array.from({ length: 60 }, () => "1,,1,1"));
    expect(messages).toHaveLength(2);
    const before = await orders(ORG_A);
    expect(await as(ORG_A, (sql) => runImportBatch(sql, messages[0]!, TODAY))).toMatchObject({ done: 50, skipped: 0 });
    expect(await as(ORG_A, (sql) => runImportBatch(sql, messages[0]!, TODAY))).toMatchObject({ outcome: "processed", done: 0, failed: 0, skipped: 50 });
    expect(await orders(ORG_A)).toBe(before + 50);
    expect((await as(ORG_A, (sql) => getImportStatus(sql, id, USER), true))).toMatchObject({ status: "running", finished: false, rows_done: 50, rows_waiting: 10 });
    await as(ORG_A, (sql) => runImportBatch(sql, messages[1]!, TODAY));
    expect(await orders(ORG_A)).toBe(before + 60);
    expect((await as(ORG_A, (sql) => getImportStatus(sql, id, USER), true))).toMatchObject({ status: "completed", rows_done: 60 });
  });

  it("rolls the whole batch back when something throws, so a retry starts clean", async () => {
    const { id, messages } = await begin(["1,,1,1", "1,,1,1"]);
    const before = await orders(ORG_A);
    await expect(
      as(ORG_A, async (sql) => {
        await runImportBatch(sql, messages[0]!, TODAY);
        throw new Error("connection dropped before COMMIT");
      }),
    ).rejects.toThrow();
    expect(await orders(ORG_A)).toBe(before);
    expect((await as(ORG_A, (sql) => getImportStatus(sql, id, USER), true))).toMatchObject({ status: "running", rows_done: 0, rows_failed: 0 });
    expect(await as(ORG_A, (sql) => runImportBatch(sql, messages[0]!, TODAY))).toMatchObject({ done: 2 });
  });

  it("stops a refused import: later batches write nothing", async () => {
    const { id, messages } = await begin(Array.from({ length: 60 }, () => "1,,1,1"));
    await as(ORG_A, (sql) => runImportBatch(sql, messages[0]!, TODAY));
    await as(ORG_A, (sql) => refuseImport(sql, id, USER, "no longer an admin"));
    const before = await orders(ORG_A);
    expect(await as(ORG_A, (sql) => runImportBatch(sql, messages[1]!, TODAY))).toEqual({ outcome: "not_running", status: "refused" });
    expect(await orders(ORG_A)).toBe(before);
    expect((await as(ORG_A, (sql) => getImportStatus(sql, id, USER), true))).toMatchObject({ status: "refused", finished: true, rows_done: 50, rows_waiting: 10, note: "no longer an admin" });
  });

  it("records the rows of a message that ran out of retries as failed, and finishes the import", async () => {
    const { id, messages } = await begin(["1,,1,1", "1,,1,1"]);
    expect(await as(ORG_A, (sql) => failBatch(sql, messages[0]!))).toMatchObject({ outcome: "processed", failed: 2 });
    const status = await as(ORG_A, (sql) => getImportStatus(sql, id, USER), true);
    expect(status).toMatchObject({ status: "completed", rows_done: 0, rows_failed: 2 });
    expect(status?.failed_examples[0]?.reason).toBe(GAVE_UP);
  });
});

describe("who an import belongs to", () => {
  it("is refused when the envelope names another user, even in the same company", async () => {
    const { messages } = await begin(["1,,1,1"]);
    const forged = { ...messages[0]!, envelope: envelope(ORG_A, "someone-else") };
    const before = await orders(ORG_A);
    expect(await as(ORG_A, (sql) => runImportBatch(sql, forged, TODAY))).toEqual({ outcome: "not_yours" });
    expect(await orders(ORG_A)).toBe(before);
  });

  it("cannot reach another company's import: a message for company B's import, run as company A, finds nothing", async () => {
    const bImport = "00000000-0000-4000-8000-00000000000b";
    const message: ImportMessage = { v: 1, envelope: envelope(ORG_A, "someone"), importId: bImport, batch: 1, rows: [{ row: 5, cells: ["1", "", "1", "1"] }] };
    const before = await orders(ORG_A);
    expect(await as(ORG_A, (sql) => runImportBatch(sql, message, TODAY))).toEqual({ outcome: "unknown_import" });
    expect(await as(ORG_A, (sql) => failBatch(sql, message))).toEqual({ outcome: "unknown_import" });
    expect(await orders(ORG_A)).toBe(before);
    expect(Number((await db.pg.query<{ n: number }>("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1", [ORG_B])).rows[0]?.n)).toBe(1); // still only B's own row
  });

  it("shows a person only their own imports, and nothing of company B's", async () => {
    const mine = await as(ORG_A, (sql) => listImports(sql, USER, 50), true);
    expect(mine.length).toBeGreaterThan(0);
    expect(JSON.stringify(mine)).not.toContain(MARKER);
    expect(await as(ORG_A, (sql) => listImports(sql, "someone", 50), true)).toEqual([]); // B's import was started by "someone"
    const other = (await as(ORG_A, (sql) => listImports(sql, USER, 1), true))[0]!;
    expect(await as(ORG_A, (sql) => getImportStatus(sql, other.import_id, "another-user"), true)).toBeNull();
    expect(await as(ORG_A, (sql) => getImportStatus(sql, "00000000-0000-4000-8000-00000000000b", "someone"), true)).toBeNull();
  });

  it("is enforced by the database: forged rows for another company and changes to ownership are refused", async () => {
    await expect(as(ORG_A, (sql) => sql("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, gen_random_uuid(), 'x', 1)", [ORG_B]))).rejects.toThrow(/row-level security/);
    await expect(as(ORG_A, (sql) => sql("UPDATE imports SET org_id = $1", [ORG_B]))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("UPDATE imports SET started_by = 'me'"))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("DELETE FROM imports"))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("UPDATE import_rows SET status = 'done'"))).rejects.toThrow(/permission denied/);
    await expect(as(ORG_A, (sql) => sql("UPDATE imports SET rows_done = 9999"))).rejects.toThrow(/check constraint/);
    const dup = await begin(["1,,1,1"]);
    await as(ORG_A, (sql) => runImportBatch(sql, dup.messages[0]!, TODAY));
    await expect(as(ORG_A, (sql) => sql("INSERT INTO import_rows (org_id, import_id, row_no, status, reason) VALUES (current_setting('app.tenant_id', true), $1::uuid, 2, 'failed', 'x')", [dup.id]))).rejects.toThrow(/duplicate key/);
  });
});

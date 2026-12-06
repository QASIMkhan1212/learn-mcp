// Bulk order import (step 12): the CSV rules, the message that travels on the queue, and the
// SQL that records progress. Everything here works on a Sql function inside forTenant, so the
// company comes from row-level security and never from a value we pass.
import { z } from "zod";
import { createOrder } from "./data";
import type { Row, Sql } from "./db";
import { TenantEnvelope } from "./tenant";

export const IMPORT_QUEUE_NAME = "order-imports";
export const IMPORT_DLQ_NAME = "order-imports-dlq";
export const IMPORT_HEADER = ["customer_id", "order_date", "product_id", "quantity"] as const;
export const IMPORT_LIMITS = { maxRows: 500, maxBytes: 100_000, maxLineLength: 200, batchSize: 50, maxQuantity: 10_000 } as const;

/** One CSV data line, still as text: the consumer validates it, because it must not trust the queue. */
const MessageRow = z.object({
  row: z.number().int().min(2).max(IMPORT_LIMITS.maxRows + 1_000),
  cells: z.array(z.string().max(IMPORT_LIMITS.maxLineLength)).max(12),
});
export type MessageRow = z.infer<typeof MessageRow>;

/** What one queue message carries: the tenant envelope, the import, and up to 50 rows. */
export const ImportMessage = z.object({
  v: z.literal(1),
  envelope: TenantEnvelope,
  importId: z.string().uuid(),
  batch: z.number().int().min(1),
  rows: z.array(MessageRow).min(1).max(IMPORT_LIMITS.batchSize),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

export type ParsedCsv = { ok: true; rows: MessageRow[] } | { ok: false; message: string };

/**
 * Checks what can be checked before anything is queued: size, the header, the number of rows.
 * A bad ROW is not a reason to refuse the file: it is recorded as a failed row, so the rest imports.
 */
export function parseImportCsv(text: string): ParsedCsv {
  if (new TextEncoder().encode(text).length > IMPORT_LIMITS.maxBytes) {
    return { ok: false, message: `The CSV is larger than ${IMPORT_LIMITS.maxBytes / 1000} KB. Split it into smaller files and import them one at a time.` };
  }
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first < 0) return { ok: false, message: "The CSV is empty. It needs a header line and at least one row." };
  const header = (lines[first] ?? "").split(",").map((c) => c.trim().toLowerCase());
  if (header.length !== IMPORT_HEADER.length || header.some((c, i) => c !== IMPORT_HEADER[i])) {
    return { ok: false, message: `The first line must be exactly this header: ${IMPORT_HEADER.join(",")}. Leave order_date empty to use today.` };
  }
  const rows: MessageRow[] = [];
  for (let i = first + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    if (line.length > IMPORT_LIMITS.maxLineLength) return { ok: false, message: `Line ${i + 1} is longer than ${IMPORT_LIMITS.maxLineLength} characters. Check the file is a plain CSV.` };
    rows.push({ row: i + 1, cells: line.split(",").map((c) => c.trim()) });
  }
  if (rows.length === 0) return { ok: false, message: "The CSV has a header but no rows." };
  if (rows.length > IMPORT_LIMITS.maxRows) return { ok: false, message: `The CSV has ${rows.length} rows; the limit is ${IMPORT_LIMITS.maxRows} per import. Split it and import the parts one at a time.` };
  return { ok: true, rows };
}

/** Rows into messages of at most batchSize. Every message wraps the same tenant envelope. */
export function toMessages(rows: MessageRow[], envelope: TenantEnvelope, importId: string): ImportMessage[] {
  const out: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += IMPORT_LIMITS.batchSize) {
    out.push({ v: 1, envelope, importId, batch: out.length + 1, rows: rows.slice(i, i + IMPORT_LIMITS.batchSize) });
  }
  return out;
}

// ---- checking one row --------------------------------------------------------------------

const wholeNumber = (text: string | undefined) => (text !== undefined && /^\d{1,9}$/.test(text) ? Number(text) : null);

export type CheckedRow = { ok: true; customer_id: number; order_date: string | undefined; product_id: number; quantity: number } | { ok: false; reason: string };

/** The reasons are fixed sentences: they never repeat what was in the file. */
export function checkRow(cells: string[]): CheckedRow {
  if (cells.length !== IMPORT_HEADER.length) return { ok: false, reason: `Expected ${IMPORT_HEADER.length} columns (${IMPORT_HEADER.join(", ")}).` };
  const [c, d, p, q] = cells;
  const customer_id = wholeNumber(c);
  if (!customer_id) return { ok: false, reason: "customer_id must be a whole number greater than 0." };
  const product_id = wholeNumber(p);
  if (!product_id) return { ok: false, reason: "product_id must be a whole number greater than 0." };
  const quantity = wholeNumber(q);
  if (!quantity || quantity > IMPORT_LIMITS.maxQuantity) return { ok: false, reason: `quantity must be a whole number from 1 to ${IMPORT_LIMITS.maxQuantity}.` };
  if (d) {
    const real = /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
    if (!real) return { ok: false, reason: "order_date must be a real date as YYYY-MM-DD, or empty for today." };
  }
  return { ok: true, customer_id, order_date: d || undefined, product_id, quantity };
}

// ---- the import's own records -------------------------------------------------------------

export async function startImport(sql: Sql, importId: string, userId: string, totalRows: number): Promise<void> {
  await sql("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES (current_setting('app.tenant_id', true), $1::uuid, $2, $3)", [importId, userId, totalRows]);
}

/** The rows could not be queued: nothing will ever run for this import. */
export async function failImport(sql: Sql, importId: string, note: string): Promise<void> {
  await sql("UPDATE imports SET status = 'failed', note = $2, updated_at = now() WHERE import_id = $1::uuid AND status = 'running'", [importId, note]);
}

/** Stops a running import. Whatever was already written stays; nothing more is written. */
export async function refuseImport(sql: Sql, importId: string, startedBy: string, note: string): Promise<void> {
  await sql("UPDATE imports SET status = 'refused', note = $3, updated_at = now() WHERE import_id = $1::uuid AND started_by = $2 AND status = 'running'", [importId, startedBy, note]);
}

/** Counts come from the rows themselves, so a retry can never count a row twice. */
async function refreshCounts(sql: Sql, importId: string): Promise<void> {
  await sql(
    `UPDATE imports i
        SET rows_done = c.done, rows_failed = c.failed,
            status = CASE WHEN i.status = 'running' AND c.done + c.failed >= i.total_rows THEN 'completed' ELSE i.status END,
            updated_at = now()
       FROM (SELECT count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'failed')::int AS failed
               FROM import_rows WHERE import_id = $1::uuid) c
      WHERE i.import_id = $1::uuid`,
    [importId],
  );
}

const recordRow = (sql: Sql, importId: string, row: number, orderId: number | null, reason: string | null) =>
  sql(
    "INSERT INTO import_rows (org_id, import_id, row_no, status, order_id, reason) VALUES (current_setting('app.tenant_id', true), $1::uuid, $2, $3, $4, $5)",
    [importId, row, orderId === null ? "failed" : "done", orderId, reason],
  );

export type BatchOutcome =
  | { outcome: "processed"; done: number; failed: number; skipped: number }
  | { outcome: "unknown_import" | "not_yours" }
  | { outcome: "not_running"; status: string };

/**
 * Handles one message inside ONE transaction. The import row is locked first (FOR UPDATE), so two
 * batches of the same import take turns and the counts stay right. A row that is already recorded
 * is skipped, which is what makes a redelivered message harmless. If anything throws, the whole
 * transaction rolls back and the message can simply be tried again.
 */
export async function runImportBatch(sql: Sql, message: ImportMessage, today: string): Promise<BatchOutcome> {
  const found = await sql("SELECT status, started_by FROM imports WHERE import_id = $1::uuid FOR UPDATE", [message.importId]);
  const imp = found[0];
  if (!imp) return { outcome: "unknown_import" };
  // The import must belong to the person named in the envelope (the company is already enforced by RLS).
  if (imp.started_by !== message.envelope.userId) return { outcome: "not_yours" };
  if (imp.status !== "running") return { outcome: "not_running", status: String(imp.status) };

  const seen = new Set((await sql("SELECT row_no FROM import_rows WHERE import_id = $1::uuid AND row_no = ANY($2::int[])", [message.importId, message.rows.map((r) => r.row)])).map((r: Row) => Number(r.row_no)));
  let done = 0;
  let failed = 0;
  for (const { row, cells } of message.rows) {
    if (seen.has(row)) continue;
    const checked = checkRow(cells);
    if (!checked.ok) {
      await recordRow(sql, message.importId, row, null, checked.reason);
      failed++;
      continue;
    }
    const result = await createOrder(sql, { customer_id: checked.customer_id, order_date: checked.order_date, items: [{ product_id: checked.product_id, quantity: checked.quantity }] }, today);
    if (!result.ok) {
      await recordRow(sql, message.importId, row, null, result.message.slice(0, 300));
      failed++;
    } else {
      await recordRow(sql, message.importId, row, Number(result.order.order_id), null);
      done++;
    }
  }
  await refreshCounts(sql, message.importId);
  return { outcome: "processed", done, failed, skipped: message.rows.length - done - failed };
}

export const GAVE_UP = "This batch could not be processed after several tries, so none of its rows were imported. Import them again in a new import.";

/** A message that ran out of retries: its rows are recorded as failed so the import can finish. */
export async function failBatch(sql: Sql, message: ImportMessage): Promise<BatchOutcome> {
  const found = await sql("SELECT status, started_by FROM imports WHERE import_id = $1::uuid FOR UPDATE", [message.importId]);
  const imp = found[0];
  if (!imp) return { outcome: "unknown_import" };
  if (imp.started_by !== message.envelope.userId) return { outcome: "not_yours" };
  if (imp.status !== "running") return { outcome: "not_running", status: String(imp.status) };
  const seen = new Set((await sql("SELECT row_no FROM import_rows WHERE import_id = $1::uuid AND row_no = ANY($2::int[])", [message.importId, message.rows.map((r) => r.row)])).map((r: Row) => Number(r.row_no)));
  let failed = 0;
  for (const { row } of message.rows) {
    if (seen.has(row)) continue;
    await recordRow(sql, message.importId, row, null, GAVE_UP);
    failed++;
  }
  await refreshCounts(sql, message.importId);
  return { outcome: "processed", done: 0, failed, skipped: message.rows.length - failed };
}

// ---- get_import_status ---------------------------------------------------------------------

export interface ImportStatus {
  import_id: string;
  status: string;
  finished: boolean;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  rows_waiting: number;
  note: string | null;
  started_at: string;
  failed_examples: { row: number; reason: string }[];
  failure_summary: { reason: string; rows: number }[];
}

const EXAMPLES = 10;
const SUMMARY = 5;

const statusOf = (r: Row): ImportStatus => ({
  import_id: String(r.import_id),
  status: String(r.status),
  finished: r.status !== "running",
  total_rows: Number(r.total_rows),
  rows_done: Number(r.rows_done),
  rows_failed: Number(r.rows_failed),
  rows_waiting: Number(r.total_rows) - Number(r.rows_done) - Number(r.rows_failed),
  note: r.note === null || r.note === undefined ? null : String(r.note),
  started_at: String(r.started_at),
  failed_examples: [],
  failure_summary: [],
});

const COLUMNS = "import_id::text AS import_id, status, total_rows, rows_done, rows_failed, note, created_at::text AS started_at";

/** One import of this user, with a few failed rows and the failure reasons counted. Null when it is not theirs or not there. */
export async function getImportStatus(sql: Sql, importId: string, userId: string): Promise<ImportStatus | null> {
  const found = await sql(`SELECT ${COLUMNS} FROM imports WHERE import_id = $1::uuid AND started_by = $2`, [importId, userId]);
  if (!found[0]) return null;
  const status = statusOf(found[0]);
  const examples = await sql("SELECT row_no, reason FROM import_rows WHERE import_id = $1::uuid AND status = 'failed' ORDER BY row_no LIMIT $2", [importId, EXAMPLES]);
  const summary = await sql("SELECT reason, count(*)::int AS rows FROM import_rows WHERE import_id = $1::uuid AND status = 'failed' GROUP BY reason ORDER BY rows DESC, reason LIMIT $2", [importId, SUMMARY]);
  status.failed_examples = examples.map((r) => ({ row: Number(r.row_no), reason: String(r.reason) }));
  status.failure_summary = summary.map((r) => ({ reason: String(r.reason), rows: Number(r.rows) }));
  return status;
}

/** This user's latest imports, newest first, without row details. */
export async function listImports(sql: Sql, userId: string, limit = 5): Promise<ImportStatus[]> {
  const rows = await sql(`SELECT ${COLUMNS} FROM imports WHERE started_by = $1 ORDER BY created_at DESC, import_id LIMIT $2`, [userId, limit]);
  return rows.map(statusOf);
}

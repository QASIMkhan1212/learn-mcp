// MCP Tasks (the io.modelcontextprotocol/tasks extension, step 14). A task is the standard way for a
// client to track long work: the server answers a tool call with a task handle instead of a result,
// and the client reads the task with tasks/get, answers its questions with tasks/update and stops it
// with tasks/cancel. Here every task IS one run of the sales report Workflow from step 13: the task
// id is the run's id, and the status is read from the report's row in Neon, so any copy of the
// stateless Worker can answer for it. Nothing about a task lives in memory.
//
// Tasks is a beta extension; the SDK has no runtime for it, so these three methods are registered
// by hand, the same way the SDK registers the skills methods. Clients that do not declare the
// extension use the step 13 tools (start_sales_report, get_report_status, approve_report) instead.
import type { McpServer } from "@modelcontextprotocol/server";
import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Sql } from "./db";
import { pagesFor, type ReportRecord } from "./reports";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const POLL_INTERVAL_MS = 3000;
/** The key of the one question a task asks. Keys are never reused, and this task asks it once. */
export const CONFIRM_KEY = "confirm-large-report";

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** What the client sees. Fixed sentences and numbers only: never data text, so a task cannot carry instructions. */
export type TaskView = {
  resultType: "complete";
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs?: number;
  inputRequests?: Record<string, unknown>;
  result?: { content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown> };
  error?: { code: number; message: string };
};

/** Postgres writes "2026-12-05 09:00:00.123456+00"; the wire wants ISO 8601 ("2026-12-05T09:00:00.123Z"). */
export const iso = (value: string): string => {
  const normal = value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  const d = new Date(normal);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
};

/** Does this request come from a client that declared the Tasks extension (in its per-request capabilities)? */
export function clientSupportsTasks(envelope: object | undefined): boolean {
  const capabilities = (envelope as Record<string, { extensions?: Record<string, unknown> } | undefined> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  return capabilities?.extensions?.[TASKS_EXTENSION_ID] !== undefined;
}

/**
 * The report's own status, in task words. Pure: the same row always gives the same task.
 *   running -> working            needs_confirmation -> input_required (an elicitation form)
 *   pending_approval -> working   (a company admin must approve it: approve_report)
 *   published -> completed        refused, expired, failed -> failed        cancelled -> cancelled
 */
export function taskFromReport(r: ReportRecord): TaskView {
  const base = { resultType: "complete" as const, taskId: r.report_id, createdAt: iso(r.created_at), lastUpdatedAt: iso(r.updated_at), ttlMs: TASK_TTL_MS };
  switch (r.status) {
    case "needs_confirmation": {
      const orders = r.order_count ?? 0;
      const message = `The sales report for ${r.year} covers ${orders} orders (about ${pagesFor(orders)} pages of 500). Run it?`;
      return {
        ...base,
        status: "input_required",
        statusMessage: message,
        pollIntervalMs: POLL_INTERVAL_MS,
        inputRequests: {
          [CONFIRM_KEY]: {
            method: "elicitation/create",
            params: { mode: "form", message, requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Run this report?", default: false } }, required: ["confirm"] } },
          },
        },
      };
    }
    case "pending_approval":
      return { ...base, status: "working", statusMessage: "The report is ready and waiting for a company admin to approve it (approve_report). It is published after that.", pollIntervalMs: POLL_INTERVAL_MS };
    case "published": {
      const s = (r.summary ?? {}) as { orders?: number; revenue?: number; top_products?: { name: string }[] };
      const text = `Sales report ${r.year} published: ${s.orders ?? 0} orders, revenue ${s.revenue ?? 0}; top product ${s.top_products?.[0]?.name ?? "none"}.`;
      return { ...base, status: "completed", result: { content: [{ type: "text", text }], structuredContent: { report_id: r.report_id, year: r.year, status: r.status, summary: r.summary ?? {} } } };
    }
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: r.note ?? "Cancelled." };
    case "refused":
    case "expired":
    case "failed":
      return { ...base, status: "failed", statusMessage: r.note ?? "The report did not finish.", error: { code: -32603, message: r.note ?? "The report did not finish." } };
    default:
      return { ...base, status: "working", statusMessage: r.stage ?? "starting", pollIntervalMs: POLL_INTERVAL_MS };
  }
}

/** What the tool call returns instead of a result: the handle, durable already (the row is committed before this). */
export function createTaskResult(r: ReportRecord) {
  const { resultType: _complete, result: _r, error: _e, inputRequests: _i, ...task } = taskFromReport(r);
  void _complete, _r, _e, _i;
  return { resultType: "task" as const, ...task };
}

export interface TaskDeps {
  /** The caller's report, or null when it is not theirs to see (starter, or an admin of the company). */
  find(taskId: string, admin: boolean): Promise<ReportRecord | null>;
  userId: string;
  isAdmin: boolean;
  /** Sends the starter's answer to the waiting run. */
  confirm(taskId: string, confirm: boolean): Promise<void>;
  /** Terminates the run and marks the report cancelled. */
  cancel(taskId: string): Promise<void>;
  /** Counts a write against the user's limit; throws a protocol error when over it. */
  gate(): Promise<void>;
}

const Id = z.object({ taskId: z.string() });
const UuidId = z.object({ taskId: z.string().uuid() });
const Answer = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.object({ confirm: z.boolean().optional() }).optional() });
const unknownTask = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown task.");

/** Registers tasks/get, tasks/update and tasks/cancel, and declares the extension. Call before the server connects. */
export function attachTasks(mcp: McpServer, deps: TaskDeps): void {
  const server = mcp.server;
  // A malformed id is the same answer as a missing task: a guessed id reveals nothing.
  const parse = <T>(schema: z.ZodType<T>, params: unknown): T => {
    const r = schema.safeParse(params);
    if (!r.success) throw unknownTask();
    return r.data;
  };

  server.setRequestHandler("tasks/get", { params: Id }, async (params) => {
    const report = await deps.find(parse(UuidId, params).taskId, deps.isAdmin);
    if (!report) throw unknownTask();
    return taskFromReport(report);
  });

  server.setRequestHandler("tasks/update", { params: z.object({ taskId: z.string(), inputResponses: z.record(z.string(), z.unknown()).optional() }) }, async (params, ctx) => {
    // Only the person who started the task may answer its question, not an admin on their behalf.
    if (!z.string().uuid().safeParse(params.taskId).success) throw unknownTask();
    const report = await deps.find(params.taskId, false);
    if (!report) throw unknownTask();
    // Keys that are unknown or no longer outstanding are ignored, as the extension says.
    const answer = Answer.safeParse(((params.inputResponses ?? (ctx as { mcpReq?: { inputResponses?: Record<string, unknown> } }).mcpReq?.inputResponses) ?? {})[CONFIRM_KEY]);
    if (report.status === "needs_confirmation" && answer.success) {
      await deps.gate();
      await deps.confirm(report.report_id, answer.data.action === "accept" && answer.data.content?.confirm === true);
    }
    return { resultType: "complete" as const };
  });

  server.setRequestHandler("tasks/cancel", { params: Id }, async (params) => {
    const report = await deps.find(parse(UuidId, params).taskId, deps.isAdmin);
    if (!report) throw unknownTask();
    // Cooperative: a finished task simply stays as it ended.
    if (!["published", "refused", "expired", "failed", "cancelled"].includes(report.status)) {
      await deps.gate();
      await deps.cancel(report.report_id);
    }
    return { resultType: "complete" as const };
  });

  server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
}

export type { Sql };

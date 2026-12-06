// Observability (step 17). Cloudflare's automatic tracing shows the Worker, its subrequests and Durable Object calls;
// these helpers add what it cannot know: which TOOL, which COMPANY, and how long each database, queue and workflow
// call took. Every line is one JSON object carrying `requestId`, so Workers Logs can group a whole tool call.
// A span NEVER carries SQL text, parameters, arguments or results: only names, counts and durations.
import type { Conn, Connect } from "./db";

export interface SpanContext {
  requestId: string;
  orgId: string;
  userId?: string;
}

export type LogFn = (line: Record<string, unknown>) => void;
const defaultLog: LogFn = (line) => console.log(JSON.stringify(line));

/** The kind of a failure, never its message (a message can quote a row or a host name). */
export function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** Times `fn` and logs one `span` line, whether it succeeds or fails. The error is re-thrown unchanged. */
export async function span<T>(name: string, ctx: SpanContext, fn: () => Promise<T>, extra: () => Record<string, unknown> = () => ({}), log: LogFn = defaultLog): Promise<T> {
  const started = Date.now();
  try {
    const value = await fn();
    log({ event: "span", name, requestId: ctx.requestId, orgId: ctx.orgId, ok: true, ms: Date.now() - started, ...extra() });
    return value;
  } catch (error) {
    log({ event: "span", name, requestId: ctx.requestId, orgId: ctx.orgId, ok: false, errorType: errorKind(error), ms: Date.now() - started, ...extra() });
    throw error;
  }
}

/** Wraps a Connect so each connection logs ONE `db.transaction` span: how many statements ran and how long it took. */
export function tracedConnect(connect: Connect, ctx: SpanContext, log: LogFn = defaultLog): Connect {
  return async () => {
    const started = Date.now();
    let statements = 0;
    let failed: string | undefined;
    const conn = await connect();
    const traced: Conn = {
      query: async (text, params) => {
        statements++;
        try {
          return await conn.query(text, params);
        } catch (error) {
          failed ??= errorKind(error);
          throw error;
        }
      },
      end: async () => {
        log({ event: "span", name: "db.transaction", requestId: ctx.requestId, orgId: ctx.orgId, ok: failed === undefined, ...(failed ? { errorType: failed } : {}), statements, ms: Date.now() - started });
        return conn.end();
      },
    };
    return traced;
  };
}

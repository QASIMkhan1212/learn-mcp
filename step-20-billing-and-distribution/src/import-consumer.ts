// The Worker's queue consumer (step 12). It runs long after the request that queued the work, so it
// trusts nothing it was handed: the message is validated, the tenant envelope is parsed, and the
// person's membership and role are read from the database again right before anything is written.
import { forTenant } from "./db";
import { currentRole, isAdmin } from "./identity";
import { queueRole } from "./environments";
import { failBatch, ImportMessage, refuseImport, runImportBatch } from "./imports";
import type { Router } from "./router";

import { NOTE_PLAN_ENDED } from "./billing";

export interface ConsumerDeps {
  db: D1Database;
  router: Router;
  /** Today as YYYY-MM-DD, a function so tests can fix it. */
  today: () => string;
  /** Does this company's plan still include background work, asked NOW? Absent means yes (tests of the consumer alone). */
  entitled?: (orgId: string) => Promise<boolean>;
}

export const NO_LONGER_MEMBER = "The person who started this import is no longer a member of the company, so the remaining rows were not imported.";
export const NO_LONGER_ADMIN = "The person who started this import no longer has a role that may import orders, so the remaining rows were not imported.";

/** Waits longer after each failed try: 10, 20, 40 seconds, never more than a minute. */
export const retryDelay = (attempts: number) => Math.min(60, 5 * 2 ** attempts);

/**
 * Which errors retry and which do not:
 *  - A message that is not valid, an import that does not exist or belongs to someone else, an import
 *    already refused or finished: retrying can never change the answer, so the message is acknowledged
 *    (and logged) and dropped.
 *  - A row that is wrong (bad number, unknown customer): not an error at all. It is recorded as a failed
 *    row and the batch carries on.
 *  - Anything unexpected (Neon unreachable, a timeout): thrown, so the message is retried with a delay.
 *    The batch ran in one transaction, so nothing was half written. After max_retries the queue moves it
 *    to the dead-letter queue, where the second handler below records its rows as failed.
 */
export async function consumeImports(batch: MessageBatch<unknown>, deps: ConsumerDeps): Promise<void> {
  const deadLetter = queueRole(batch.queue) === "import-dlq";
  for (const message of batch.messages) {
    try {
      await handleOne(message.body, deadLetter, deps);
      message.ack();
    } catch (error) {
      console.error(JSON.stringify({ event: "import_batch_error", queue: batch.queue, attempts: message.attempts, kind: error instanceof Error ? error.name : "unknown", code: typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined }));
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

async function handleOne(body: unknown, deadLetter: boolean, deps: ConsumerDeps): Promise<void> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) {
    console.error(JSON.stringify({ event: "import_message_invalid", queue: deadLetter ? "order-imports-dlq" : "order-imports" }));
    return;
  }
  const message = parsed.data;
  const { orgId, userId, requestId } = message.envelope;

  // Authority at run time: ask the database NOW who this person is, not the token or the message.
  const role = await currentRole(deps.db, orgId, userId);
  // The tenant context only picks the database (shared or the company's own); the company is the envelope's.
  const ctx = await deps.router.resolve({ orgId, userId, requestId, role: role ?? "none" });
  const connect = deps.router.connectFor(ctx);

  if (deadLetter) {
    // Recording that rows were NOT imported writes no business data, so it needs no right to import.
    const result = await forTenant(connect, orgId, (sql) => failBatch(sql, message));
    log("import_batch_dead_lettered", message, result.outcome);
    return;
  }

  if (role === null || !isAdmin({ userId, orgId, role, requestId })) {
    const note = role === null ? NO_LONGER_MEMBER : NO_LONGER_ADMIN;
    await forTenant(connect, orgId, (sql) => refuseImport(sql, message.importId, userId, note));
    log("import_batch_refused", message, role === null ? "not_a_member" : "role_not_allowed");
    return;
  }

  // The plan is part of the authority too: a cancellation stops queued batches at this check.
  if (deps.entitled && !(await deps.entitled(orgId))) {
    await forTenant(connect, orgId, (sql) => refuseImport(sql, message.importId, userId, NOTE_PLAN_ENDED));
    log("import_batch_refused", message, "plan_ended");
    return;
  }

  const result = await forTenant(connect, orgId, (sql) => runImportBatch(sql, message, deps.today()));
  log("import_batch", message, result.outcome, result.outcome === "processed" ? { done: result.done, failed: result.failed, skipped: result.skipped } : {});
}

// Log the event, never the rows.
function log(event: string, message: ImportMessage, outcome: string, extra: Record<string, number> = {}) {
  console.log(JSON.stringify({ event, requestId: message.envelope.requestId, orgId: message.envelope.orgId, importId: message.importId, batch: message.batch, outcome, ...extra }));
}

// The generate_sales_report Workflow (step 13): a durable job with ordered steps, retries and a wait.
// Each step's result is saved by Workflows, so after a crash or a restart the run carries on from the
// last finished step instead of starting again. That is why every step must be safe to repeat.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { forTenant, type Sql } from "./db";
import { currentRole, isAdmin } from "./identity";
import { buildSummary, closeReport, countOrders, emptyTotals, MAX_PAGES, mergePartial, needConfirmation, pagesFor, publishReport, readPage, recordOrderCount, resumeReport, saveReport, setStage, type PagePartial } from "./reports";
import { backgroundAllowed, NOTE_PLAN_ENDED } from "./billing";
import { hyperdriveConnect } from "./db";
import { createRouter } from "./router";
import { TenantEnvelope } from "./tenant";

/** What the tool hands the Workflow. The envelope comes from the verified token, never from tool input. */
export const ReportParams = z.object({
  envelope: TenantEnvelope,
  year: z.number().int().min(2000).max(2100),
  /** Started as an MCP task (step 14): a large report asks the starter to confirm first. Plain runs never wait for a confirmation. */
  asTask: z.boolean().optional(),
});
export type ReportParams = z.infer<typeof ReportParams>;

export const APPROVAL_EVENT = "report-approval";
export const ApprovalPayload = z.object({ approverId: z.string().min(1).max(128) });
/** How long a finished report waits for an admin. While it waits, the instance uses no compute. */
export const APPROVAL_TIMEOUT = "3 days";

/** Step 14: a large report waits for the person who started it (MCP task status input_required). */
export const CONFIRM_EVENT = "report-confirmation";
export const ConfirmPayload = z.object({ userId: z.string().min(1).max(128), confirm: z.boolean() });
export const CONFIRM_TIMEOUT = "1 day";
export const DEFAULT_LARGE_REPORT_ORDERS = 5000;
/** The size above which a task asks first. Set by the LARGE_REPORT_ORDERS variable (1 to 100,000). */
export const largeReportLimit = (e: { LARGE_REPORT_ORDERS?: string }): number => {
  const n = Number(e.LARGE_REPORT_ORDERS);
  return Number.isInteger(n) && n >= 1 && n <= 100_000 ? n : DEFAULT_LARGE_REPORT_ORDERS;
};
export const NOTE_DECLINED = "You chose not to run this large report, so it was cancelled.";
export const NOTE_CONFIRM_EXPIRED = "Nobody confirmed this large report in time, so it was not run.";
export const NOTE_BAD_CONFIRMATION = "The answer was not valid, so the large report was cancelled.";
export const NOTE_WRONG_ANSWERER = "The answer did not come from the person who started this report, so it was cancelled.";
export const NOTE_CANCELLED = "This task was cancelled.";

export const NOTE_STARTER_GONE = "The person who started this report is no longer a member of the company, so it was not continued.";
export const NOTE_APPROVER_NOT_ADMIN = "The person who approved this report is no longer an admin of the company, so it was not published.";
export const NOTE_BAD_APPROVAL = "The approval did not name a valid approver, so the report was not published.";
export const NOTE_EXPIRED = "Nobody approved this report in time, so it was not published.";
export const NOTE_FAILED = "A step of this report kept failing, so it could not be finished.";
export const NOTE_TOO_BIG = "That year has more orders than one report can cover. Nothing was published.";

// Steps that talk to the database or D1 retry a few times with growing waits, and give up after a minute each try.
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export interface ReportOutcome { status: "published" | "refused" | "expired" | "failed" | "cancelled"; note?: string }

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    const parsed = ReportParams.safeParse(event.payload);
    // A run with no valid tenant envelope must not touch any data, and retrying cannot fix it.
    if (!parsed.success) throw new NonRetryableError("The Workflow has no valid tenant envelope");
    const { envelope, year, asTask } = parsed.data;
    const { orgId, userId, requestId } = envelope;
    const reportId = event.instanceId;

    // Every database access goes through the tenant router and forTenant, for the envelope's company.
    const tenant = async <T>(fn: (sql: Sql) => Promise<T>): Promise<T> => {
      const router = createRouter(this.env);
      const ctx = await router.resolve({ orgId, userId, requestId, role: "workflow" });
      return forTenant(router.connectFor(ctx), orgId, fn);
    };
    // Billing always lives in the shared database. Asked again before each consequential step: a cancelled plan stops the run.
    const entitled = () => backgroundAllowed(hyperdriveConnect(this.env.HYPERDRIVE), orgId);
    const close = (status: "refused" | "expired" | "failed" | "cancelled", note: string) => tenant((sql) => closeReport(sql, reportId, status, note));

    try {
      // Authority at run time: is the person who started this still a member? Asked again before the report is saved.
      const starterIn = await step.do("check-starter", DB_STEP, async () => (await currentRole(this.env.DB, orgId, userId)) !== null);
      if (!starterIn) {
        await step.do("refuse-starter-gone", DB_STEP, () => close("refused", NOTE_STARTER_GONE));
        return { status: "refused", note: NOTE_STARTER_GONE };
      }
      if (!(await step.do("check-plan", DB_STEP, entitled))) {
        await step.do("refuse-plan-ended", DB_STEP, () => close("refused", NOTE_PLAN_ENDED));
        return { status: "refused", note: NOTE_PLAN_ENDED };
      }

      // How big is the year? Counted first, so progress can say "page 3 of about 12" and a large report can ask first.
      const orderCount = await step.do("count-orders", DB_STEP, () =>
        tenant(async (sql) => {
          const n = await countOrders(sql, year);
          await recordOrderCount(sql, reportId, n);
          return n;
        }),
      );
      const pageTotal = pagesFor(orderCount);

      // A large report, started as a task, asks the person who started it before it spends the work (input_required).
      if (asTask && orderCount > largeReportLimit(this.env)) {
        await step.do("ask-confirmation", DB_STEP, () => tenant((sql) => needConfirmation(sql, reportId)));
        let answer: z.infer<typeof ConfirmPayload> | null;
        try {
          const event = await step.waitForEvent<{ userId: string; confirm: boolean }>("wait-for-confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
          const body = ConfirmPayload.safeParse(event.payload);
          answer = body.success ? body.data : null;
        } catch {
          await step.do("mark-confirmation-expired", DB_STEP, () => close("expired", NOTE_CONFIRM_EXPIRED));
          return { status: "expired", note: NOTE_CONFIRM_EXPIRED };
        }
        // The answer counts only from the person who started the task, and only if they are STILL a member now.
        const verdict = await step.do("resume-or-cancel", DB_STEP, async (): Promise<ReportOutcome | null> => {
          const stop = async (note: string): Promise<ReportOutcome> => {
            await close("cancelled", note);
            return { status: "cancelled", note };
          };
          if (!answer) return stop(NOTE_BAD_CONFIRMATION);
          if (answer.userId !== userId) return stop(NOTE_WRONG_ANSWERER);
          if ((await currentRole(this.env.DB, orgId, userId)) === null) return stop(NOTE_STARTER_GONE);
          if (!answer.confirm) return stop(NOTE_DECLINED);
          await tenant((sql) => resumeReport(sql, reportId));
          return null; // carry on
        });
        if (verdict) return verdict;
      }

      // Read the year in pages. Each page is its own step: finished pages are never read again after a restart.
      let total: PagePartial = emptyTotals();
      let cursor = 0;
      let finished = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const part = await step.do(`read-page-${page}`, DB_STEP, () =>
          tenant(async (sql) => {
            const result = await readPage(sql, year, cursor);
            await setStage(sql, reportId, `reading orders (page ${page} of about ${pageTotal})`, page);
            return result;
          }),
        );
        total = mergePartial(total, part);
        if (part.nextCursor === null) {
          finished = true;
          break;
        }
        cursor = part.nextCursor;
      }
      if (!finished) throw new NonRetryableError(NOTE_TOO_BIG);

      const summary = await step.do("compute-summary", DB_STEP, () => tenant((sql) => buildSummary(sql, year, total)));

      // Saving is the first write of the finished report, so the right to continue is checked again here.
      const refusedNote = await step.do("save-report", DB_STEP, async (): Promise<string | null> => {
        if ((await currentRole(this.env.DB, orgId, userId)) === null) {
          await close("refused", NOTE_STARTER_GONE);
          return NOTE_STARTER_GONE;
        }
        if (!(await entitled())) {
          await close("refused", NOTE_PLAN_ENDED);
          return NOTE_PLAN_ENDED;
        }
        await tenant((sql) => saveReport(sql, reportId, summary));
        return null;
      });
      if (refusedNote) return { status: "refused", note: refusedNote };

      // Wait for an admin. The instance sleeps here for up to 3 days and costs nothing while it does.
      let approverId: string;
      try {
        const approval = await step.waitForEvent<{ approverId: string }>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        const body = ApprovalPayload.safeParse(approval.payload);
        if (!body.success) {
          await step.do("refuse-bad-approval", DB_STEP, () => close("refused", NOTE_BAD_APPROVAL));
          return { status: "refused", note: NOTE_BAD_APPROVAL };
        }
        approverId = body.data.approverId;
      } catch {
        await step.do("mark-expired", DB_STEP, () => close("expired", NOTE_EXPIRED));
        return { status: "expired", note: NOTE_EXPIRED };
      }

      // The consequential action. Who may publish is decided NOW, from the database, not when the run
      // started or when the approval was sent: the starter must still be a member and the approver still an admin.
      return await step.do("publish-or-refuse", DB_STEP, async (): Promise<ReportOutcome> => {
        if ((await currentRole(this.env.DB, orgId, userId)) === null) {
          await close("refused", NOTE_STARTER_GONE);
          return { status: "refused", note: NOTE_STARTER_GONE };
        }
        const approverRole = await currentRole(this.env.DB, orgId, approverId);
        if (approverRole === null || !isAdmin({ userId: approverId, orgId, role: approverRole, requestId })) {
          await close("refused", NOTE_APPROVER_NOT_ADMIN);
          return { status: "refused", note: NOTE_APPROVER_NOT_ADMIN };
        }
        if (!(await entitled())) {
          await close("refused", NOTE_PLAN_ENDED);
          return { status: "refused", note: NOTE_PLAN_ENDED };
        }
        // Repeating this step after it succeeded finds the report no longer waiting and changes nothing.
        await tenant((sql) => publishReport(sql, reportId, approverId));
        return { status: "published" };
      });
    } catch (error) {
      console.error(JSON.stringify({ event: "report_workflow_failed", requestId, orgId, reportId, kind: error instanceof Error ? error.name : "unknown" }));
      // Best effort: record that it failed so the status tool can say so, then let the run end as errored.
      await step.do("record-failure", DB_STEP, () => close("failed", error instanceof NonRetryableError && error.message === NOTE_TOO_BIG ? NOTE_TOO_BIG : NOTE_FAILED)).catch(() => undefined);
      throw error;
    }
  }
}

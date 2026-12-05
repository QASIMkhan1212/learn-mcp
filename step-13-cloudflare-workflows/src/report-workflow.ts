// The generate_sales_report Workflow (step 13): a durable job with ordered steps, retries and a wait.
// Each step's result is saved by Workflows, so after a crash or a restart the run carries on from the
// last finished step instead of starting again. That is why every step must be safe to repeat.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { forTenant, type Sql } from "./db";
import { currentRole, isAdmin } from "./identity";
import { buildSummary, closeReport, emptyTotals, MAX_PAGES, mergePartial, publishReport, readPage, saveReport, setStage, type PagePartial } from "./reports";
import { createRouter } from "./router";
import { TenantEnvelope } from "./tenant";

/** What the tool hands the Workflow. The envelope comes from the verified token, never from tool input. */
export const ReportParams = z.object({ envelope: TenantEnvelope, year: z.number().int().min(2000).max(2100) });
export type ReportParams = z.infer<typeof ReportParams>;

export const APPROVAL_EVENT = "report-approval";
export const ApprovalPayload = z.object({ approverId: z.string().min(1).max(128) });
/** How long a finished report waits for an admin. While it waits, the instance uses no compute. */
export const APPROVAL_TIMEOUT = "3 days";

export const NOTE_STARTER_GONE = "The person who started this report is no longer a member of the company, so it was not continued.";
export const NOTE_APPROVER_NOT_ADMIN = "The person who approved this report is no longer an admin of the company, so it was not published.";
export const NOTE_BAD_APPROVAL = "The approval did not name a valid approver, so the report was not published.";
export const NOTE_EXPIRED = "Nobody approved this report in time, so it was not published.";
export const NOTE_FAILED = "A step of this report kept failing, so it could not be finished.";
export const NOTE_TOO_BIG = "That year has more orders than one report can cover. Nothing was published.";

// Steps that talk to the database or D1 retry a few times with growing waits, and give up after a minute each try.
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export interface ReportOutcome { status: "published" | "refused" | "expired" | "failed"; note?: string }

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    const parsed = ReportParams.safeParse(event.payload);
    // A run with no valid tenant envelope must not touch any data, and retrying cannot fix it.
    if (!parsed.success) throw new NonRetryableError("The Workflow has no valid tenant envelope");
    const { envelope, year } = parsed.data;
    const { orgId, userId, requestId } = envelope;
    const reportId = event.instanceId;

    // Every database access goes through the tenant router and forTenant, for the envelope's company.
    const tenant = async <T>(fn: (sql: Sql) => Promise<T>): Promise<T> => {
      const router = createRouter(this.env);
      const ctx = await router.resolve({ orgId, userId, requestId, role: "workflow" });
      return forTenant(router.connectFor(ctx), orgId, fn);
    };
    const close = (status: "refused" | "expired" | "failed", note: string) => tenant((sql) => closeReport(sql, reportId, status, note));

    try {
      // Authority at run time: is the person who started this still a member? Asked again before the report is saved.
      const starterIn = await step.do("check-starter", DB_STEP, async () => (await currentRole(this.env.DB, orgId, userId)) !== null);
      if (!starterIn) {
        await step.do("refuse-starter-gone", DB_STEP, () => close("refused", NOTE_STARTER_GONE));
        return { status: "refused", note: NOTE_STARTER_GONE };
      }

      // Read the year in pages. Each page is its own step: finished pages are never read again after a restart.
      let total: PagePartial = emptyTotals();
      let cursor = 0;
      let finished = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const part = await step.do(`read-page-${page}`, DB_STEP, () =>
          tenant(async (sql) => {
            const result = await readPage(sql, year, cursor);
            await setStage(sql, reportId, `reading orders (page ${page})`, page);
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
      const saved = await step.do("save-report", DB_STEP, async () => {
        if ((await currentRole(this.env.DB, orgId, userId)) === null) {
          await close("refused", NOTE_STARTER_GONE);
          return false;
        }
        await tenant((sql) => saveReport(sql, reportId, summary));
        return true;
      });
      if (!saved) return { status: "refused", note: NOTE_STARTER_GONE };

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

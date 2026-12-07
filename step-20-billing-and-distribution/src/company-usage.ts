// CompanyUsage: one Durable Object per company (named org:<orgId>) that counts the company's tool calls for the
// month and holds the plan's limit.
//
// Why a Durable Object and not KV or Neon: the count must be exact under parallel calls. Every request for one name
// reaches ONE object, which runs one method at a time, and `consume` reads and writes storage without awaiting in
// between, so 20 parallel calls can never all see "9 of 10 used". KV is eventually consistent (it would let them all
// through) and a database round trip on every tool call would be slow and costly.
//
// It holds a COPY of the plan: Neon (company_billing) is the source of truth. The copy is written by the Stripe webhook
// when the plan changes, and refreshed from Neon when it is older than PLAN_TTL_MS or missing.
import { DurableObject } from "cloudflare:workers";
import type { PlanName } from "./billing";

export const PLAN_TTL_MS = 10 * 60 * 1000;

export interface StoredPlan {
  plan: PlanName;
  monthlyCalls: number;
  background: boolean;
  status: string;
  /** When this copy was written (ms since the epoch). */
  at: number;
}

export type ConsumeResult = { allowed: true; used: number; limit: number } | { allowed: false; used: number; limit: number };

const USED_PREFIX = "used:";

export class CompanyUsage extends DurableObject {
  getPlan(): StoredPlan | null {
    return this.ctx.storage.kv.get<StoredPlan>("plan") ?? null;
  }

  /** Overwrites the copy: the webhook calls this after Neon says the plan changed. */
  setPlan(plan: Omit<StoredPlan, "at">): StoredPlan {
    const stored = { ...plan, at: Date.now() };
    this.ctx.storage.kv.put("plan", stored);
    return stored;
  }

  /**
   * Adds `units` to this month's count unless that would pass the limit. A refused call is not counted. `month` is
   * YYYY-MM in UTC and comes from the caller's clock, so a new month starts a new count.
   */
  consume(units: number, month: string): ConsumeResult {
    const plan = this.getPlan();
    // No plan copy means the caller skipped the refresh: refuse rather than count against an unknown limit.
    if (!plan) return { allowed: false, used: 0, limit: 0 };
    const key = `${USED_PREFIX}${month}`;
    const used = this.ctx.storage.kv.get<number>(key) ?? 0;
    if (used + units > plan.monthlyCalls) return { allowed: false, used, limit: plan.monthlyCalls };
    this.ctx.storage.kv.put(key, used + units);
    // Months that are over are never read again.
    for (const old of this.ctx.storage.kv.list<number>({ prefix: USED_PREFIX })) if (old[0] !== key) this.ctx.storage.kv.delete(old[0]);
    return { allowed: true, used: used + units, limit: plan.monthlyCalls };
  }

  usage(month: string): { used: number; limit: number } {
    return { used: this.ctx.storage.kv.get<number>(`${USED_PREFIX}${month}`) ?? 0, limit: this.getPlan()?.monthlyCalls ?? 0 };
  }
}

export const usageFor = (ns: DurableObjectNamespace<CompanyUsage>, name: string) => ns.get(ns.idFromName(name));

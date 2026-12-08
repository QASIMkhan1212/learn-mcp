// POST /stripe/webhook (step 20). Stripe calls it; there is no signed-in person, so the ONLY proof of who is calling is the
// signature. Order of work: size limit -> signature on the exact bytes -> parse -> apply (once, in order) -> copy the plan to
// the company's usage object. Any failure after the signature check answers 500 so Stripe retries; an event that is not
// ours or not interesting answers 200 so Stripe stops sending it.
import { handleStripeEvent, parseStripeEvent, verifyStripeSignature, type PaidPlan } from "./billing";
import { usageFor } from "./company-usage";
import { hyperdriveConnect, type Connect } from "./db";
import { tenantObjectName } from "./tenant";

const MAX_BODY_BYTES = 256 * 1024;

export interface WebhookEnv {
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
  HYPERDRIVE: Hyperdrive;
  COMPANY_USAGE: DurableObjectNamespace<import("./company-usage").CompanyUsage>;
}

export const priceMap = (env: Pick<WebhookEnv, "STRIPE_PRICE_PRO" | "STRIPE_PRICE_TEAM">): Record<string, PaidPlan> => {
  const out: Record<string, PaidPlan> = {};
  if (env.STRIPE_PRICE_PRO) out[env.STRIPE_PRICE_PRO] = "pro";
  if (env.STRIPE_PRICE_TEAM) out[env.STRIPE_PRICE_TEAM] = "team";
  return out;
};

const reply = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function handleWebhookRequest(request: Request, env: WebhookEnv, options: { connect?: Connect; now?: () => number } = {}): Promise<Response> {
  if (request.method !== "POST") return reply(405, { error: "POST only" });
  if (!env.STRIPE_WEBHOOK_SECRET) return reply(503, { error: "Billing webhooks are not configured." });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return reply(413, { error: "Body too large." });
  // The exact bytes, before any parsing: the signature covers them.
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return reply(413, { error: "Body too large." });
  const nowSeconds = Math.floor((options.now ?? Date.now)() / 1000);
  if (!(await verifyStripeSignature(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET, nowSeconds))) return reply(400, { error: "Invalid signature." });
  const event = parseStripeEvent(raw);
  if (!event) return reply(400, { error: "Not a test-mode Stripe event." });

  try {
    const result = await handleStripeEvent({ connect: options.connect ?? hyperdriveConnect(env.HYPERDRIVE), priceToPlan: priceMap(env) }, event);
    // Copy the plan to the company's usage object, also for a duplicate: if an earlier delivery stopped here, the retry repairs it.
    if (result.orgId && result.plan) {
      await usageFor(env.COMPANY_USAGE, tenantObjectName({ orgId: result.orgId, userId: "" }, "company")).setPlan({ plan: result.plan.plan, monthlyCalls: result.plan.monthly_calls, background: result.plan.background, status: result.plan.status });
    }
    console.log(JSON.stringify({ event: "stripe_event", stripeEventId: event.id, type: event.type, outcome: result.outcome, orgId: result.orgId ?? null }));
    return reply(200, { received: true, outcome: result.outcome });
  } catch (error) {
    console.error(JSON.stringify({ event: "stripe_event_failed", stripeEventId: event.id, type: event.type, kind: error instanceof Error ? error.name : "unknown" }));
    return reply(500, { error: "Could not apply the event; Stripe will retry." });
  }
}

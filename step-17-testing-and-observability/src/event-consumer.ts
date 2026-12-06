// Delivers events to webhook subscribers (step 15). It runs on the queue, long after the request that
// created the order, so it trusts nothing it was handed: the message is validated, the event is read back
// from the database for the message's company only, and the people who hear about it are the company's
// CURRENT members (read from the database now), each through their own object.
//
// There is no person behind this work, so it runs as the service `events-delivery`, which can read events
// and post to subscribers and can do nothing else. Delivery is at least once: the queue may hand the same
// message over twice, so each subscription remembers the event ids it has already received, and the
// receiver can drop a copy by `webhook-id` (which is the event id).
import { forTenant } from "./db";
import { EventMessage, getEvent } from "./events";
import type { Router } from "./router";
import { tenantObjectName } from "./tenant";
import { userStateFor, type UserState } from "./user-state";
import { eventBody, post, type Sender } from "./webhook";

export const SERVICE_NAME = "events-delivery";

export interface EventConsumerDeps {
  db: D1Database;
  router: Router;
  userState: DurableObjectNamespace<UserState>;
  sender: Sender;
}

/** Waits longer after each failed try: 10, 20, 40 seconds, never more than a minute. */
export const retryDelay = (attempts: number) => Math.min(60, 5 * 2 ** attempts);

export async function consumeEvents(batch: MessageBatch<unknown>, deps: EventConsumerDeps): Promise<void> {
  for (const message of batch.messages) {
    try {
      const complete = await handleOne(message.body, deps);
      if (complete) message.ack();
      else message.retry({ delaySeconds: retryDelay(message.attempts) });
    } catch (error) {
      console.error(JSON.stringify({ event: "event_delivery_error", service: SERVICE_NAME, attempts: message.attempts, kind: error instanceof Error ? error.name : "unknown" }));
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

/** True when every subscriber was handled (delivered, dropped or given up on), false when a retry could still help. */
async function handleOne(body: unknown, deps: EventConsumerDeps): Promise<boolean> {
  const parsed = EventMessage.safeParse(body);
  if (!parsed.success) {
    console.error(JSON.stringify({ event: "event_message_invalid", service: SERVICE_NAME }));
    return true; // retrying cannot make it valid
  }
  const { envelope, eventId } = parsed.data;
  const { orgId, requestId } = envelope;

  const ctx = await deps.router.resolve({ orgId, userId: envelope.userId, requestId, role: "service" });
  const connect = deps.router.connectFor(ctx);
  const event = await forTenant(connect, orgId, (sql) => getEvent(sql, eventId), { readOnly: true });
  if (!event) {
    console.error(JSON.stringify({ event: "event_not_found", service: SERVICE_NAME, requestId, orgId }));
    return true;
  }

  // Only people who are members of this company right now can have a subscription that hears about it.
  const members = (await deps.db.prepare('SELECT "userId" FROM member WHERE "organizationId" = ?1').bind(orgId).all<{ userId: string }>()).results;
  const payload = eventBody(event);
  let delivered = 0;
  let retry = false;
  for (const member of members) {
    const state = userStateFor(deps.userState, tenantObjectName({ orgId, userId: member.userId }));
    for (const sub of await state.dueSubscriptions(event.name)) {
      if (await state.alreadyDelivered(sub.id, eventId)) continue;
      const result = await post(deps.sender, sub.url, sub.secret, eventId, sub.id, payload);
      if (result.ok) {
        await state.recordDelivery(sub.id, eventId, null);
        delivered++;
      } else if (result.kind === "gone") {
        await state.removeSubscription(sub.id); // the receiver said it no longer wants these
      } else if (result.kind === "fatal") {
        await state.recordDelivery(sub.id, eventId, "http_4xx"); // too large for the receiver: retrying cannot help
      } else {
        await state.recordDelivery(sub.id, eventId, result.kind);
        retry = true;
      }
    }
  }
  console.log(JSON.stringify({ event: "event_delivered", service: SERVICE_NAME, requestId, orgId, name: event.name, eventId, delivered, retry }));
  return !retry;
}

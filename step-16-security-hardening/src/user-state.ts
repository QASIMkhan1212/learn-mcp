// UserState: one Durable Object per signed-in user (named org:<orgId>:user:<userId>). It holds the
// small state that must be exact and cannot wait a minute for KV to agree: a draft order built over
// several tool calls, and a count of the user's recent write calls (the rate limit).
//
// Why a Durable Object: every request for one name reaches ONE object, which runs one request's
// code at a time between awaits. Every method below reads and writes storage WITHOUT awaiting in
// between, so two parallel calls can never both read the same old count or draft.
//
// It is not a business database: the order itself is written to Neon only when the draft is
// submitted. The object keeps nothing but scratch state, and clears it by an alarm.
import { DurableObject } from "cloudflare:workers";

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a submit may hold the draft before another submit is allowed to take over. */
export const SUBMIT_CLAIM_MS = 60 * 1000;
export const MAX_DRAFT_LINES = 20;
export const MAX_LINE_QUANTITY = 10_000;

export interface DraftLine {
  product_id: number;
  quantity: number;
}
export interface Draft {
  customer_id: number | null;
  /** YYYY-MM-DD or null (today). */
  order_date: string | null;
  lines: DraftLine[];
  /** When the draft last changed (ms since the epoch). The alarm clears a draft left untouched. */
  updated_at: number;
}
interface StoredDraft extends Draft {
  /** Set while submit_draft is saving the order, so a second submit cannot save it twice. */
  submit_token: string | null;
  submit_started_at: number | null;
}

export interface DraftChange {
  customer_id?: number | undefined;
  order_date?: string | undefined;
  items?: DraftLine[] | undefined;
  remove_product_ids?: number[] | undefined;
}

/** A webhook subscription to business events (step 15). The secret is the one the CLIENT chose; it stays in here. */
export interface Subscription {
  id: string;
  name: string;
  url: string;
  secret: string;
  /** When it stops delivering unless refreshed (ms since the epoch). */
  refreshBefore: number;
  lastDeliveryAt: number | null;
  /** A category such as "timeout" or "http_5xx", never the receiver's reply. */
  lastError: string | null;
}
export const MAX_SUBSCRIPTIONS = 10;
/** Event ids already delivered per subscription, so a redelivered queue message does not post twice. */
const DELIVERED_KEPT = 200;

export type RateResult = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };
export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };
export type BeginSubmit = { ok: true; token: string; draft: Draft } | { ok: false; message: string };

const publicDraft = ({ submit_token: _t, submit_started_at: _s, ...draft }: StoredDraft): Draft => draft;

export class UserState extends DurableObject {
  // ---- rate limit ----------------------------------------------------------------

  /**
   * A sliding window: allowed while fewer than `limit` calls happened in the last `windowMs`.
   * A call that is refused is not counted, so waiting is enough to get through.
   */
  checkRate(limit: number, windowMs: number, bucket = "rate"): RateResult {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(bucket) ?? []).filter((t) => t > now - windowMs);
    if (recent.length >= limit) {
      const oldest = recent[0] ?? now;
      this.ctx.storage.kv.put(bucket, recent);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)) };
    }
    recent.push(now);
    this.ctx.storage.kv.put(bucket, recent);
    return { allowed: true, remaining: limit - recent.length };
  }

  // ---- the draft order -----------------------------------------------------------

  getDraft(): Draft | null {
    const draft = this.#load();
    return draft ? publicDraft(draft) : null;
  }

  /** Adds quantities to lines (or creates them), removes lines, and sets the customer or date. */
  addToDraft(change: DraftChange): DraftResult {
    const draft = this.#load() ?? { customer_id: null, order_date: null, lines: [], updated_at: 0, submit_token: null, submit_started_at: null };
    if (this.#submitting(draft)) return { ok: false, message: "The draft is being submitted right now. Wait a few seconds, then check it with view_draft." };

    if (change.customer_id !== undefined) draft.customer_id = change.customer_id;
    if (change.order_date !== undefined) draft.order_date = change.order_date;
    const remove = new Set(change.remove_product_ids ?? []);
    draft.lines = draft.lines.filter((l) => !remove.has(l.product_id));
    for (const item of change.items ?? []) {
      const line = draft.lines.find((l) => l.product_id === item.product_id);
      if (line) line.quantity += item.quantity;
      else draft.lines.push({ product_id: item.product_id, quantity: item.quantity });
    }
    if (draft.lines.length > MAX_DRAFT_LINES) return { ok: false, message: `A draft holds at most ${MAX_DRAFT_LINES} lines. Remove some with remove_product_ids first. Nothing was changed.` };
    const tooMany = draft.lines.find((l) => l.quantity > MAX_LINE_QUANTITY);
    if (tooMany) return { ok: false, message: `Product ${tooMany.product_id} would reach ${tooMany.quantity} units; the limit is ${MAX_LINE_QUANTITY} per line. Nothing was changed.` };

    draft.updated_at = Date.now();
    this.ctx.storage.kv.put("draft", draft);
    // Every change moves the clean-up forward: the draft expires a day after its LAST change.
    void this.ctx.storage.setAlarm(draft.updated_at + DRAFT_TTL_MS);
    return { ok: true, draft: publicDraft(draft) };
  }

  clearDraft(): DraftResult | { ok: true; draft: null } {
    const draft = this.#load();
    if (draft && this.#submitting(draft)) return { ok: false, message: "The draft is being submitted right now. Wait a few seconds, then check it with view_draft." };
    this.ctx.storage.kv.delete("draft");
    void this.ctx.storage.deleteAlarm();
    return { ok: true, draft: null };
  }

  /**
   * Claims the draft for saving. Only one submit can hold it: a second call (a double click, a
   * retry while the first is still running) is refused instead of saving the order twice. A claim
   * left behind by a crashed request expires after SUBMIT_CLAIM_MS.
   */
  beginSubmit(): BeginSubmit {
    const draft = this.#load();
    if (!draft || draft.lines.length === 0) return { ok: false, message: "There is no draft order to submit. Build one with add_to_draft first." };
    if (this.#submitting(draft)) return { ok: false, message: "This draft is already being submitted. Wait a few seconds, then check with view_draft or get_order before trying again." };
    if (draft.customer_id === null) return { ok: false, message: "The draft has no customer yet. Add one with add_to_draft (customer_id), then submit." };
    draft.submit_token = crypto.randomUUID();
    draft.submit_started_at = Date.now();
    this.ctx.storage.kv.put("draft", draft);
    return { ok: true, token: draft.submit_token, draft: publicDraft(draft) };
  }

  /** The order is saved: clear the draft, but only if this is still the submit that holds it. */
  finishSubmit(token: string): boolean {
    const draft = this.#load();
    if (!draft || draft.submit_token !== token) return false;
    this.ctx.storage.kv.delete("draft");
    void this.ctx.storage.deleteAlarm();
    return true;
  }

  /** The order was NOT saved: release the claim and keep the draft so it can be fixed and retried. */
  abortSubmit(token: string): void {
    const draft = this.#load();
    if (!draft || draft.submit_token !== token) return;
    draft.submit_token = null;
    draft.submit_started_at = null;
    this.ctx.storage.kv.put("draft", draft);
  }

  // ---- single-use confirmations (step 16) -------------------------------------------
  /**
   * Spends a nonce: true the first time, false afterwards (until it expires). A confirmation for a destructive
   * tool carries one, so replaying the same confirmed call does the action only once.
   */
  useOnce(nonce: string, ttlMs: number): boolean {
    const key = `once:${nonce}`;
    const now = Date.now();
    if ((this.ctx.storage.kv.get<number>(key) ?? 0) > now) return false;
    this.ctx.storage.kv.put(key, now + ttlMs);
    void this.#scheduleAlarm();
    return true;
  }

  // ---- event subscriptions (step 15) -----------------------------------------------
  // Each person's webhook subscriptions live in their own object, next to their drafts. They are
  // exact (no await between a read and the write that follows), expire by themselves, and are
  // never visible to another person: the object's name is built from the verified company and user.

  /** Adds a subscription or refreshes it (same id): the delivery history is kept. */
  putSubscription(sub: Omit<Subscription, "lastDeliveryAt" | "lastError">): Subscription {
    const old = this.ctx.storage.kv.get<Subscription>(`sub:${sub.id}`);
    const next: Subscription = { ...sub, lastDeliveryAt: old?.lastDeliveryAt ?? null, lastError: old?.lastError ?? null };
    this.ctx.storage.kv.put(`sub:${sub.id}`, next);
    void this.#scheduleAlarm();
    return next;
  }
  getSubscription(id: string): Subscription | null {
    const sub = this.ctx.storage.kv.get<Subscription>(`sub:${id}`) ?? null;
    return sub && sub.refreshBefore > Date.now() ? sub : null;
  }
  removeSubscription(id: string): boolean {
    const had = this.ctx.storage.kv.get(`sub:${id}`) !== undefined;
    this.ctx.storage.kv.delete(`sub:${id}`);
    this.ctx.storage.kv.delete(`sent:${id}`);
    return had;
  }
  /** How many live subscriptions this person holds (expired ones are dropped first). */
  countSubscriptions(): number {
    return this.#subscriptions().length;
  }
  /** The live subscriptions to one event name: what the delivery consumer posts to. */
  dueSubscriptions(name: string): Subscription[] {
    return this.#subscriptions().filter((s) => s.name === name);
  }
  alreadyDelivered(id: string, eventId: string): boolean {
    return (this.ctx.storage.kv.get<string[]>(`sent:${id}`) ?? []).includes(eventId);
  }
  /** error null: delivered (remember the event id). Otherwise remember only the category of the failure. */
  recordDelivery(id: string, eventId: string, error: string | null): void {
    const sub = this.ctx.storage.kv.get<Subscription>(`sub:${id}`);
    if (!sub) return;
    if (error === null) {
      const sent = [...(this.ctx.storage.kv.get<string[]>(`sent:${id}`) ?? []), eventId].slice(-DELIVERED_KEPT);
      this.ctx.storage.kv.put(`sent:${id}`, sent);
      sub.lastDeliveryAt = Date.now();
      sub.lastError = null;
    } else {
      sub.lastError = error;
    }
    this.ctx.storage.kv.put(`sub:${id}`, sub);
  }
  #subscriptions(): Subscription[] {
    const now = Date.now();
    const live: Subscription[] = [];
    for (const [key, value] of this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })) {
      if (value.refreshBefore > now) live.push(value);
      else {
        this.ctx.storage.kv.delete(key);
        this.ctx.storage.kv.delete(`sent:${value.id}`);
      }
    }
    return live;
  }
  /** One alarm for everything this object has to clean up: the draft's expiry and the subscriptions' expiries. */
  async #scheduleAlarm(): Promise<void> {
    const draft = this.#load();
    const times = [...(draft ? [draft.updated_at + DRAFT_TTL_MS] : []), ...[...this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })].map(([, v]) => v.refreshBefore), ...[...this.ctx.storage.kv.list<number>({ prefix: "once:" })].map(([, until]) => until)];
    if (times.length) await this.ctx.storage.setAlarm(Math.max(Math.min(...times), Date.now() + 1000));
    else await this.ctx.storage.deleteAlarm();
  }

  // ---- clean-up ------------------------------------------------------------------

  /**
   * Runs when the alarm fires, even if the object was asleep: Cloudflare wakes it. A draft untouched
   * for a day is cleared. An object nobody calls is evicted from memory after a short idle time; its
   * storage stays, and costs nothing to keep until the alarm or the next call wakes it.
   */
  async alarm(): Promise<void> {
    const draft = this.#load();
    const now = Date.now();
    if (draft && now - draft.updated_at >= DRAFT_TTL_MS) {
      this.ctx.storage.kv.delete("draft");
    }
    this.#subscriptions(); // drops the expired ones
    for (const [key, until] of this.ctx.storage.kv.list<number>({ prefix: "once:" })) if (until <= now) this.ctx.storage.kv.delete(key);
    // Rate entries older than a minute are useless; drop them so an idle object keeps no residue.
    for (const bucket of ["rate", "reads"]) {
      const rate = (this.ctx.storage.kv.get<number[]>(bucket) ?? []).filter((t) => t > now - 60_000);
      if (rate.length) this.ctx.storage.kv.put(bucket, rate);
      else this.ctx.storage.kv.delete(bucket);
    }
    await this.#scheduleAlarm();
  }

  #load(): StoredDraft | null {
    return this.ctx.storage.kv.get<StoredDraft>("draft") ?? null;
  }
  #submitting(draft: StoredDraft): boolean {
    return draft.submit_token !== null && draft.submit_started_at !== null && Date.now() - draft.submit_started_at < SUBMIT_CLAIM_MS;
  }
}

/** The signed-in user's object. The name is built from the VERIFIED company and user, never from tool input. */
export function userStateFor(namespace: DurableObjectNamespace<UserState>, name: string): DurableObjectStub<UserState> {
  return namespace.get(namespace.idFromName(name));
}

// UserState: one Durable Object per signed-in user (named org:<orgId>:user:<userId>). It holds the small
// state that must be exact and cannot wait a minute for KV to agree: a purchase-order DRAFT built over several
// messages, a count of the user's recent write calls (the rate limit), and single-use confirmation nonces.
//
// Why a Durable Object: every request for one name reaches ONE object, which runs one request's code at a time
// between awaits. Every method below reads and writes storage WITHOUT awaiting in between, so two parallel
// calls can never both read the same old count or draft.
//
// It is not a business database: the purchase order is written to Neon only when the draft is submitted.
import { DurableObject } from "cloudflare:workers";

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a submit may hold the draft before another submit is allowed to take over. */
export const SUBMIT_CLAIM_MS = 60 * 1000;
export const MAX_DRAFT_LINES = 20;
export const MAX_LINE_QUANTITY = 100_000;

export interface DraftLine {
  product_id: number;
  quantity: number;
}
export interface Draft {
  supplier_id: number | null;
  note: string | null;
  lines: DraftLine[];
  /** When the draft last changed (ms since the epoch). The alarm clears a draft left untouched. */
  updated_at: number;
}
interface StoredDraft extends Draft {
  /** Set while submit_po_draft is saving the order, so a second submit cannot save it twice. */
  submit_token: string | null;
  submit_started_at: number | null;
}

export interface DraftChange {
  supplier_id?: number | undefined;
  note?: string | undefined;
  items?: DraftLine[] | undefined;
  remove_product_ids?: number[] | undefined;
}

export type RateResult = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };
export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };
export type BeginSubmit = { ok: true; token: string; draft: Draft } | { ok: false; message: string };

const publicDraft = ({ submit_token: _t, submit_started_at: _s, ...draft }: StoredDraft): Draft => draft;
const BUSY = "The draft is being submitted right now. Wait a few seconds, then check it with view_po_draft.";

export class UserState extends DurableObject {
  // ---- rate limit ----------------------------------------------------------------

  /** A sliding window: allowed while fewer than `limit` calls happened in the last `windowMs`. A refused call is not counted. */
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

  // ---- the purchase-order draft --------------------------------------------------

  getDraft(): Draft | null {
    const draft = this.#load();
    return draft ? publicDraft(draft) : null;
  }

  /** Adds quantities to lines (or creates them), removes lines, and sets the supplier or note. */
  addToDraft(change: DraftChange): DraftResult {
    const draft = this.#load() ?? { supplier_id: null, note: null, lines: [], updated_at: 0, submit_token: null, submit_started_at: null };
    if (this.#submitting(draft)) return { ok: false, message: BUSY };
    if (change.supplier_id !== undefined) draft.supplier_id = change.supplier_id;
    if (change.note !== undefined) draft.note = change.note;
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
    if (draft && this.#submitting(draft)) return { ok: false, message: BUSY };
    this.ctx.storage.kv.delete("draft");
    void this.ctx.storage.deleteAlarm();
    return { ok: true, draft: null };
  }

  /** Claims the draft for saving. Only one submit can hold it; a claim left by a crashed request expires. */
  beginSubmit(): BeginSubmit {
    const draft = this.#load();
    if (!draft || draft.lines.length === 0) return { ok: false, message: "There is no draft purchase order to submit. Build one with add_to_po_draft first." };
    if (this.#submitting(draft)) return { ok: false, message: "This draft is already being submitted. Wait a few seconds, then check with view_po_draft or list_purchase_orders before trying again." };
    if (draft.supplier_id === null) return { ok: false, message: "The draft has no supplier yet. Add one with add_to_po_draft (supplier_id), then submit." };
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
  /** Spends a nonce: true the first time, false afterwards (until it expires). */
  useOnce(nonce: string, ttlMs: number): boolean {
    const key = `once:${nonce}`;
    const now = Date.now();
    if ((this.ctx.storage.kv.get<number>(key) ?? 0) > now) return false;
    this.ctx.storage.kv.put(key, now + ttlMs);
    void this.#scheduleAlarm();
    return true;
  }

  async #scheduleAlarm(): Promise<void> {
    const draft = this.#load();
    const onces = [...this.ctx.storage.kv.list<number>({ prefix: "once:" })].map(([, v]) => v);
    const times = [...(draft ? [draft.updated_at + DRAFT_TTL_MS] : []), ...onces];
    if (times.length) await this.ctx.storage.setAlarm(Math.max(Math.min(...times), Date.now() + 1000));
    else await this.ctx.storage.deleteAlarm();
  }

  /** Runs when the alarm fires, even if the object was asleep: a draft untouched for a day is cleared, spent nonces and old rate entries dropped. */
  async alarm(): Promise<void> {
    const draft = this.#load();
    const now = Date.now();
    if (draft && now - draft.updated_at >= DRAFT_TTL_MS) this.ctx.storage.kv.delete("draft");
    for (const [key, until] of this.ctx.storage.kv.list<number>({ prefix: "once:" })) if (until <= now) this.ctx.storage.kv.delete(key);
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

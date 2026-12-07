// Webhook delivery for events (step 15), following the Standard Webhooks signing that the MCP Events
// extension uses: the receiver can check that a POST really came from this server and was not altered.
//
//   signed content = webhook-id + "." + webhook-timestamp + "." + the exact body bytes
//   webhook-signature = "v1," + base64(HMAC-SHA256(key, signed content))
//   key = the base64 part of the secret the CLIENT chose (whsec_<base64>)
import type { EventOccurrence } from "./events";

export const SECRET_RE = /^whsec_([A-Za-z0-9+/]+={0,2})$/;
const enc = new TextEncoder();

/** The raw key bytes of a whsec_ secret, or null when it is not valid (wrong shape, or not 24 to 64 bytes). */
export function secretKey(secret: string): Uint8Array | null {
  const m = SECRET_RE.exec(secret);
  if (!m) return null;
  try {
    const raw = Uint8Array.from(atob(m[1] as string), (c) => c.charCodeAt(0));
    return raw.length >= 24 && raw.length <= 64 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Where a webhook may point. This is a first line of defence against a subscriber aiming the server at
 * something inside a network (SSRF): https only, a real host name with a dot, no address written as numbers,
 * no "localhost" or internal names, no user name in the URL. Cloudflare Workers also cannot reach private
 * networks from `fetch`, and redirects are never followed (see deliver).
 */
export function checkCallbackUrl(value: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "delivery.url is not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "delivery.url must start with https://" };
  if (url.username || url.password) return { ok: false, reason: "delivery.url must not contain a user name or password" };
  const host = url.hostname.toLowerCase();
  const numeric = /^[0-9.]+$/.test(host) || host.includes(":") || /^0x/i.test(host);
  if (numeric) return { ok: false, reason: "delivery.url must use a host name, not an IP address" };
  if (!host.includes(".") || host === "localhost" || /\.(local|localhost|internal|lan|home|corp|test)$/.test(host)) return { ok: false, reason: "delivery.url must point to a public host name" };
  if (url.port && url.port !== "443") return { ok: false, reason: "delivery.url must use the standard https port" };
  if (value.length > 2048) return { ok: false, reason: "delivery.url is too long" };
  return { ok: true, url };
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

export async function sign(secret: string, id: string, timestamp: string, body: string): Promise<string> {
  const raw = secretKey(secret);
  if (!raw) throw new Error("not a valid webhook secret");
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `v1,${toBase64(await crypto.subtle.sign("HMAC", key, enc.encode(`${id}.${timestamp}.${body}`)))}`;
}

export type WebhookOutcome =
  | { ok: true; status: number; body: string }
  /** gone: the receiver said 410, it no longer wants this subscription. fatal: do not retry this event (413). */
  | { ok: false; kind: "gone" | "fatal" | "http_4xx" | "http_5xx" | "timeout" | "connection_refused" | "tls_error"; status?: number };

export interface Sender {
  fetch: typeof fetch;
  now: () => number;
}

/** One signed POST. The same body bytes are signed and sent. Redirects are not followed and the wait is bounded. */
export async function post(sender: Sender, url: string, secret: string, id: string, subscriptionId: string, body: string): Promise<WebhookOutcome> {
  const timestamp = String(Math.floor(sender.now() / 1000));
  const signature = await sign(secret, id, timestamp, body);
  try {
    const response = await sender.fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signature, "x-mcp-subscription-id": subscriptionId },
      body,
    });
    const text = (await response.text()).slice(0, 4096);
    if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status, body: text };
    if (response.status === 410) return { ok: false, kind: "gone", status: 410 };
    if (response.status === 413) return { ok: false, kind: "fatal", status: 413 };
    return { ok: false, kind: response.status >= 500 ? "http_5xx" : "http_4xx", status: response.status };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { ok: false, kind: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused" };
  }
}

/** The check made before a subscription starts: a one-time random value the receiver must echo back. */
export async function verifyEndpoint(sender: Sender, url: string, secret: string, subscriptionId: string): Promise<{ ok: true } | { ok: false; reason: "challenge_failed" | "timeout" | "connection_refused" | "tls_error" | "http_4xx" | "http_5xx" }> {
  const challenge = crypto.randomUUID() + crypto.randomUUID();
  const id = `msg_verification_${crypto.randomUUID()}`;
  const result = await post(sender, url, secret, id, subscriptionId, JSON.stringify({ type: "verification", challenge }));
  if (!result.ok) return { ok: false, reason: result.kind === "gone" || result.kind === "fatal" ? "http_4xx" : result.kind };
  try {
    const echoed = (JSON.parse(result.body) as { challenge?: unknown }).challenge;
    if (typeof echoed === "string" && echoed.length === challenge.length && timingSafeEqual(echoed, challenge)) return { ok: true };
  } catch {
    // not JSON: falls through to challenge_failed
  }
  return { ok: false, reason: "challenge_failed" };
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The body of an event delivery. The id of the message is the event id, so every retry carries the same one. */
export const eventBody = (event: EventOccurrence): string => JSON.stringify({ eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data, cursor: event.cursor });

// ---- subscription identity -------------------------------------------------------------------------

/** The same JSON with keys in a fixed order, so two spellings of the same arguments are one subscription. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Derived from the verified person, company, callback URL, event name and arguments. A routing handle, not a secret. */
export async function subscriptionId(parts: { orgId: string; userId: string; url: string; name: string; args: unknown }): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(canonicalJson([parts.orgId, parts.userId, parts.url, parts.name, parts.args])));
  return `sub_${[...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

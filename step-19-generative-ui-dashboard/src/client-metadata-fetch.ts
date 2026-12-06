import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// Client ID Metadata Documents (CIMD): the OAuth client_id is an https URL, and
// our server downloads the client's name and redirect URIs from it. That makes
// our Worker fetch a URL chosen by an outsider, so the fetch must be locked down.
//
// Better Auth's own Node transport checks DNS answers, which a Worker cannot do.
// A Worker's fetch() already cannot reach private networks or localhost, so the
// checks left for us are the ones below: https only, no IP literals, no
// redirects, a timeout and a size limit.
const MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.protocol !== "https:") throw new TypeError("metadata URL must use https");
  if (url.username || url.password) throw new TypeError("metadata URL must not contain credentials");
  // IPv4 literals such as 127.0.0.1, and IPv6 literals such as [::1]
  if (/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname.includes(":")) {
    throw new TypeError("metadata URL must use a host name, not an IP address");
  }

  const response = await fetch(url, {
    ...init,
    redirect: "manual", // a redirect could point at somewhere we did not check
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });

  // Refuse oversized documents before reading them.
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES) throw new TypeError("metadata document is too large");
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_BYTES) throw new TypeError("metadata document is too large");
  return new Response(body, { status: response.status, headers: response.headers });
};

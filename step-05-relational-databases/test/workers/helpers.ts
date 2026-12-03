import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import migrationSql from "../../migrations/0001_auth.sql";

export const ORIGIN = "https://example.com";
export const REDIRECT_URI = "https://client.example/callback";

/** Send a request into the Worker, as a real client would. */
export const call = (path: string, init?: RequestInit) => exports.default.fetch(new Request(`${ORIGIN}${path}`, init));

let migrated = false;
/** Apply the committed D1 migration to the test database, once. */
export async function migrate(): Promise<void> {
  if (migrated) return;
  const statements = migrationSql
    .split("\n")
    .filter((line: string) => line.trim() && !line.startsWith("--"));
  for (const statement of statements) await env.DB.exec(statement);
  migrated = true;
}

function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export interface Person {
  email: string;
  userId: string;
  token: string;
  cookie: string;
}

/**
 * Creates a user (which also creates their personal company) and walks the whole
 * OAuth flow a connector would: register a client, authorize with PKCE, approve
 * the consent screen, and exchange the code for an access token.
 */
export async function signUpAndConnect(email: string, name: string): Promise<Person> {
  await migrate();
  const signUp = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct-horse-battery", name }),
  });
  if (!signUp.ok) throw new Error(`sign-up failed: ${signUp.status} ${await signUp.text()}`);
  const userId = ((await signUp.json()) as { user: { id: string } }).user.id;
  const cookie = cookieHeader(signUp);

  const registered = await call("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test connector",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (!registered.ok) throw new Error(`register failed: ${registered.status} ${await registered.text()}`);
  const clientId = ((await registered.json()) as { client_id: string }).client_id;

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid offline_access",
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  }).toString();

  const step1 = await call(authorize.pathname + authorize.search, { headers: { cookie }, redirect: "manual" });
  const next = new URL(step1.headers.get("location") ?? "", ORIGIN);
  if (next.pathname !== "/consent") throw new Error(`expected consent redirect, got ${step1.status} ${next}`);

  // The consent page sends back only the signed query, exactly like the page script does.
  const signed = new URLSearchParams();
  const names = new Set(next.searchParams.getAll("ba_param"));
  for (const [k, v] of next.searchParams.entries()) if (k === "sig" || k === "ba_param" || names.has(k)) signed.append(k, v);
  const consent = await call("/api/auth/oauth2/consent", {
    method: "POST",
    // Browsers always send Origin; Better Auth refuses cookie requests without it (CSRF protection).
    headers: { "content-type": "application/json", cookie, origin: ORIGIN },
    body: JSON.stringify({ accept: true, oauth_query: signed.toString() }),
  });
  if (!consent.ok) throw new Error(`consent failed: ${consent.status} ${await consent.text()}`);
  const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code");
  if (!code) throw new Error("no authorization code returned");

  const tokenResponse = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  if (!tokenResponse.ok) throw new Error(`token failed: ${tokenResponse.status} ${await tokenResponse.text()}`);
  const token = ((await tokenResponse.json()) as { access_token: string }).access_token;
  return { email, userId, token, cookie };
}

/** An MCP client that sends the person's access token. */
export async function connectAs(person: Pick<Person, "token">): Promise<Client> {
  const client = new Client({ name: "step-04-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${person.token}` } },
    fetch: (url, init) => exports.default.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  return client;
}

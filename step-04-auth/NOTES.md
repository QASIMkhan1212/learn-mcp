Live /mcp URL: https://learn-mcp-step-04.<YOUR-SUBDOMAIN>.workers.dev/mcp  (replace after `npm run deploy`)

Project defence video: <paste the link after you record it (Step 04 is a milestone)>

# Step 04 notes: sign-in with Better Auth, D1 and companies

The Step 03 notes server, now behind OAuth sign-in. Claude or ChatGPT sends the person to our sign-in page, receives a token, and sends it on every `/mcp` call.

## How a connection works

1. Client calls `/mcp` with no token and gets **401** plus a `WWW-Authenticate` header that points at `/.well-known/oauth-protected-resource/mcp`.
2. The client reads that document, finds the authorization server (`/api/auth`), and reads its metadata (`/.well-known/oauth-authorization-server/api/auth`).
3. The client identifies itself: with a **Client ID Metadata Document** (its `client_id` is an https URL we download), or, as the fallback the spec still allows, **Dynamic Client Registration**. Both are switched on. I have not confirmed which one Claude or ChatGPT use today, so after connecting, look at the `oauthClient` table (see "Look at the data") to see which one it was and write it here.
4. The person lands on `/sign-in` (create an account or sign in), then `/select-company` only if they belong to more than one company, then `/consent`.
5. The client exchanges the code (PKCE) for a short-lived **JWT access token** bound to `https://<worker>/mcp`. The company is stored as the `org_id` claim.
6. Every `/mcp` call: verify the token (signature, issuer, audience, expiry) then look up the person's **current role** in D1, then build a fresh MCP server for that caller.

## Rules this step follows

- **Company** comes only from the verified token. There is no tool to switch company, and no tool takes a company or user id.
- **Role** is looked up in the `member` table on **every** request. Test: demoting someone, or removing them, takes effect on their next call even though their token is still valid (403 on the tool for a demotion, 403 at the door for a removal).
- **Notes** are stored under `org:<orgId>:user:<userId>:note:<noteId>`. Test: a second user cannot read, list, delete or open as a resource the first user's note.
- **`list_company_members`** is admin-only. A member gets a 403-style tool error.
- First sign-in creates a **personal company** and the person is its `admin`.
- No secrets in git: `BETTER_AUTH_SECRET` is a Wrangler secret (`.dev.vars.example` has a placeholder).
- The MCP handler is still created once at module level. The caller's identity is passed in per request, and the factory builds a new `McpServer` for it.

## Files

| File | What it does |
| --- | --- |
| `src/auth.ts` | Better Auth config: D1 through Kysely, organization plugin (creator is `admin`), JWT, the `mcp()` OAuth provider, CIMD, company choice (`postLogin`), `org_id` claim. |
| `src/client-metadata-fetch.ts` | Safe downloader for client metadata documents (https only, no IP addresses, no redirects, size and time limits). Better Auth's own helper needs Node DNS, which Workers do not have. |
| `src/index.ts` | Routing: pages, `/api/auth/*`, `/.well-known/*`, and the protected `/mcp`. |
| `src/identity.ts` | Reads the user and company from the token claims, the role from D1, builds the KV prefix. |
| `src/pages.ts` | The sign-in, company and consent pages (plain HTML, strict Content-Security-Policy, nonce, no framing). |
| `src/notes.ts`, `src/server.ts` | Notes storage and tools, now scoped to the caller, plus `list_company_members`. |
| `migrations/0001_auth.sql` | D1 schema generated from the plugin config (15 tables). A test checks it has not drifted from the config. |

## Run and test

```bash
cd step-04-auth
npm install --legacy-peer-deps
npm run typecheck
npm test                     # 29 tests, including a real OAuth flow with PKCE
cp .dev.vars.example .dev.vars   # then put a real random value in it
npx wrangler d1 migrations apply learn-mcp-auth --local
npm run dev
```

The tests run a complete connection: register a client, sign up, authorize with PKCE, approve consent, swap the code for a token, then call `/mcp` with it.

## Deploy (you do this part)

```bash
npx wrangler login
npm run deploy                                   # first deploy creates the KV namespace and the D1 database
openssl rand -base64 32                          # copy the output
npx wrangler secret put BETTER_AUTH_SECRET       # paste it when asked
npx wrangler d1 migrations apply learn-mcp-auth --remote
```

If the first deploy does not create the D1 database by itself, run `npx wrangler d1 create learn-mcp-auth`, paste the printed `database_id` into the `d1_databases` entry in `wrangler.jsonc`, and deploy again. Never paste the secret into a file in git.

Then connect from each client:
- **claude.ai or Claude Desktop**: Settings, Connectors, Add custom connector, URL `https://<worker>/mcp`. Sign in (create an account), allow access, then ask: "List my notes", "Note down: ...", "Who is in my company?".
- **ChatGPT**: needs a plan with custom MCP servers. Not available on the free plan, so `chatgpt.png` will be missing.
- Save screenshots in this folder as `claude.png` (sign-in and your own notes).

## Look at the data (optional)

```bash
npx wrangler d1 execute learn-mcp-auth --remote --command 'select "clientId","name","clientDiscoveryId" from "oauthClient"'
npx wrangler d1 execute learn-mcp-auth --remote --command 'select "role","organizationId","userId" from member'
```

## Security review (prompt 8)

What I checked and what is true now:
- **Token validation**: signature, issuer, audience (must be this server's `/mcp`), expiry. A garbage token gets 401 (tested). Role is never trusted from the token.
- **Redirect URIs**: only those the client registered (or published in its metadata document), and consent shows the app before it gets a code. PKCE (S256) is required.
- **CSRF**: Better Auth refuses cookie requests with no `Origin` header (the tests hit this and send one, like a browser does).
- **Pages**: strict Content-Security-Policy with a nonce, `frame-ancestors 'none'`, no URL text inserted as HTML.
- **Secrets**: one secret, set with Wrangler.
- **CORS**: `/mcp` is called by connector back ends, not by browser pages, so I did not add CORS headers.
- **Known gaps** (fine for the bootcamp, fix before a real client): anyone can create an account and register an OAuth client (consent still guards access), no email verification, no password reset email, and Better Auth's default rate limiting is per Worker instance. Step 16 hardens these.

## Not done

- Optional prompt 9 (single sign-on with `@better-auth/sso`, Enterprise-Managed Authorization). It needs a test identity provider account. Skipped for now.
- Not covered by a test: the `/select-company` page with a user in two companies (the logic is in `postLogin` in `src/auth.ts`). Try it by hand after deploy: insert a second company membership for yourself, then reconnect.
- Not verified yet: deployed URL, Claude, ChatGPT, which registration method each client uses.

## Results so far

- `npx tsc`: no errors. `npx vitest run`: 29 tests passed (13 auth and isolation, 16 notes, resources, prompts).
- Local `wrangler dev` check: `/mcp` without a token returns 401 with the discovery header; protected-resource metadata and the sign-in page are served.

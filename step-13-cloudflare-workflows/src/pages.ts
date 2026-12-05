// The small pages a person sees while connecting Claude or ChatGPT:
// sign in, choose a company, approve access, accept an invitation. They are plain HTML so a learner can
// read every line, and they talk to Better Auth's own endpoints with fetch().
//
// Safety: pages are served with a strict Content-Security-Policy (only our own
// inline script and style, which carry a one-time nonce), cannot be framed, and
// never put text from the URL into the page as HTML (only textContent).

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: .8rem; font-weight: 600; }
  input, select { width: 100%; padding: .5rem; margin-top: .25rem; box-sizing: border-box; font: inherit; }
  button { margin: 1rem .5rem 0 0; padding: .55rem 1rem; font: inherit; cursor: pointer; }
  #msg { margin-top: 1rem; color: #b00020; min-height: 1.5rem; }
  code { word-break: break-all; }
`;

// Same rule as Better Auth's own client plugin: send back only the signed
// parameters of the page's query string, as the `oauth_query` field.
const OAUTH_QUERY_JS = `
  function oauthQuery() {
    const params = new URLSearchParams(location.search);
    if (!params.has("sig")) return undefined;
    const signed = new Set(params.getAll("ba_param"));
    const out = new URLSearchParams();
    for (const [k, v] of params.entries()) if (k === "sig" || k === "ba_param" || signed.has(k)) out.append(k, v);
    return out.toString();
  }
  async function post(path, body) {
    const res = await fetch("/api/auth" + path, {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, oauth_query: oauthQuery() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error_description || "Something went wrong (" + res.status + ")");
    return data;
  }
  async function get(path) {
    const res = await fetch("/api/auth" + path, { credentials: "same-origin" });
    if (!res.ok) throw new Error("Request failed (" + res.status + ")");
    return res.json();
  }
  function go(data, fallback) { location.assign(data && data.url ? data.url : fallback); }
  function fail(e) { document.getElementById("msg").textContent = e.message; }
`;

function page(title: string, body: string, script: string, nonce: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style nonce="${nonce}">${STYLE}</style></head><body>${body}<script nonce="${nonce}">${OAUTH_QUERY_JS}${script}</script></body></html>`;
}

const signIn = (nonce: string) =>
  page(
    "Sign in to Stockroom",
    `<h1>Stockroom sales assistant</h1>
<p>Sign in to continue. New here? Create an account and we will set up your own company.</p>
<form id="f">
  <label>Name (only when creating an account)<input id="name" autocomplete="name"></label>
  <label>Email<input id="email" type="email" required autocomplete="email"></label>
  <label>Password (8 or more characters)<input id="password" type="password" required minlength="8" autocomplete="current-password"></label>
  <button type="submit" id="in">Sign in</button><button type="button" id="up">Create account</button>
</form><p id="msg" role="alert"></p>`,
    `
  const val = (id) => document.getElementById(id).value;
  async function run(path, extra) {
    try { go(await post(path, { email: val("email"), password: val("password"), ...extra }), "/signed-in"); }
    catch (e) { fail(e); }
  }
  document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault(); run("/sign-in/email", {}); });
  document.getElementById("up").addEventListener("click", () => {
    if (!document.getElementById("f").reportValidity()) return;
    run("/sign-up/email", { name: val("name") || val("email") });
  });`,
    nonce,
  );

const selectCompany = (nonce: string) =>
  page(
    "Choose a company",
    `<h1>Which company is this connection for?</h1>
<p>The assistant will only see this company's data.</p>
<label>Company<select id="org"></select></label>
<button id="go">Continue</button><p id="msg" role="alert"></p>`,
    `
  (async () => {
    try {
      const orgs = await get("/organization/list");
      const select = document.getElementById("org");
      for (const o of orgs) { const opt = document.createElement("option"); opt.value = o.id; opt.textContent = o.name; select.appendChild(opt); }
    } catch (e) { fail(e); }
  })();
  document.getElementById("go").addEventListener("click", async () => {
    try {
      await post("/organization/set-active", { organizationId: document.getElementById("org").value });
      go(await post("/oauth2/continue", { postLogin: true }), "/signed-in");
    } catch (e) { fail(e); }
  });`,
    nonce,
  );

const consent = (nonce: string) =>
  page(
    "Allow access",
    `<h1>Allow access?</h1>
<p>An app wants to use your Stockroom notes.</p>
<p>App: <code id="client"></code></p>
<p>Permissions: <code id="scope"></code></p>
<button id="allow">Allow</button><button id="deny">Deny</button><p id="msg" role="alert"></p>`,
    `
  const q = new URLSearchParams(location.search);
  document.getElementById("client").textContent = q.get("client_id") || "unknown app";
  document.getElementById("scope").textContent = q.get("scope") || "basic access";
  async function answer(accept) {
    try { go(await post("/oauth2/consent", { accept }), "/signed-in"); } catch (e) { fail(e); }
  }
  document.getElementById("allow").addEventListener("click", () => answer(true));
  document.getElementById("deny").addEventListener("click", () => answer(false));`,
    nonce,
  );

const acceptInvitation = (nonce: string) =>
  page(
    "Join a company",
    `<h1>Join a company on Stockroom</h1>
<p>You were invited to a company. Accepting adds you as a member with the role the admin chose.</p>
<p>Not signed in yet? <a href="/sign-in">Sign in</a> with the email that was invited, then open your invitation link again.</p>
<button id="accept">Accept invitation</button><p id="msg" role="alert"></p>`,
    `
  document.getElementById("accept").addEventListener("click", async () => {
    try {
      const id = new URLSearchParams(location.search).get("id");
      if (!id) throw new Error("This link has no invitation id.");
      await post("/organization/accept-invitation", { invitationId: id });
      location.assign("/signed-in");
    } catch (e) { fail(e); }
  });`,
    nonce,
  );

const done = (nonce: string) =>
  page("Signed in", `<h1>You are signed in</h1><p>You can close this tab and return to your assistant.</p>`, "", nonce);

const PAGES: Record<string, (nonce: string) => string> = {
  "/sign-in": signIn,
  "/select-company": selectCompany,
  "/consent": consent,
  "/accept-invitation": acceptInvitation,
  "/signed-in": done,
};

export function isPagePath(pathname: string): boolean {
  return pathname in PAGES;
}

export function renderPage(pathname: string): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = (PAGES[pathname] as (nonce: string) => string)(nonce);
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

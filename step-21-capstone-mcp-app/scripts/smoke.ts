export {}; // makes this file a module
// Usage: npm run smoke -- https://learn-mcp-step-21-staging.<you>.workers.dev staging
// A quick look after a deploy: is the right environment answering, is sign-in required, and (if EVAL_MCP_TOKEN is set)
// does a signed-in client see the tools? Exits 1 on the first failed check, so CI can stop a release.
const [base, expectedEnvironment] = process.argv.slice(2);
if (!base || !expectedEnvironment) {
  console.error("Usage: npm run smoke -- <base-url> <development|staging|production>");
  process.exit(1);
}
const baseOrigin = new URL(base).origin;
let failed = false;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed = true;
};

const health = await fetch(`${baseOrigin}/healthz`);
const body = (await health.json().catch(() => ({}))) as { ok?: boolean; environment?: string; version?: string };
check("healthz answers", health.status === 200 && body.ok === true);
check(`environment is ${expectedEnvironment}`, body.environment === expectedEnvironment, `got ${body.environment}`);
console.log(`release ${body.version}`);

const mcp = await fetch(`${baseOrigin}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
check("/mcp refuses a call without a token (401)", mcp.status === 401);
check("/mcp says where to sign in (WWW-Authenticate)", /^Bearer/.test(mcp.headers.get("www-authenticate") ?? ""));

const metadata = await fetch(`${baseOrigin}/.well-known/oauth-protected-resource/mcp`);
check("sign-in discovery document is published", metadata.status === 200);

const token = process.env.EVAL_MCP_TOKEN;
if (token) {
  const list = await fetch(`${baseOrigin}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) });
  const text = await list.text();
  check("a signed-in client can list the tools", list.status === 200 && text.includes("list_products"), `status ${list.status}`);
} else {
  console.log("SKIP signed-in check (set EVAL_MCP_TOKEN to include it)");
}
process.exit(failed ? 1 : 0);

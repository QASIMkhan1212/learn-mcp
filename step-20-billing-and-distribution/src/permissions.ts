// What each tool needs (step 16). One table, one place: a tool that is not in it cannot be registered
// (guard.ts refuses), and a test checks that the table agrees with each tool's annotations.
//
//   read   look at this company's data
//   write  add or change this company's data as an ordinary member
//   admin  things only a company admin may do (members, settings, imports, approvals)
//
// Two independent guards decide who may call a tool: the role in the database (every request, in the tool)
// and the scope on the token (here). The token can only NARROW what the role allows, never widen it.
export type Permission = "read" | "write" | "admin";

export const TOOL_PERMISSION = {
  add_policy_document: "admin",
  add_to_draft: "write",
  answer_business_question: "read",
  approve_report: "admin",
  bulk_import_orders: "admin",
  clear_draft: "write",
  compare_designs: "read",
  create_order: "write",
  describe_schema: "read",
  find_products: "read",
  generate_sales_report: "write",
  get_company_playbook: "read",
  get_company_settings: "read",
  get_import_status: "read",
  get_my_plan: "read",
  get_order: "read",
  get_report_status: "read",
  get_sales_summary: "read",
  invite_member: "admin",
  list_company_members: "admin",
  list_my_companies: "read",
  list_orders: "read",
  list_recent_events: "read",
  remove_member: "admin",
  search_sales_policy: "read",
  show_dashboard: "read",
  show_order_form: "read",
  show_report_task: "read",
  start_sales_report: "write",
  submit_draft: "write",
  update_company_playbook: "admin",
  update_company_settings: "admin",
  upgrade_plan: "admin",
  view_draft: "read",
} as const satisfies Record<string, Permission>;

export type ToolName = keyof typeof TOOL_PERMISSION;
export const isKnownTool = (name: string): name is ToolName => Object.hasOwn(TOOL_PERMISSION, name);

export const SCOPE_PREFIX = "stockroom:";
export const scopeFor = (permission: Permission) => `${SCOPE_PREFIX}${permission}`;
const RANK: Record<Permission, number> = { read: 1, write: 2, admin: 3 };

/**
 * May a token with these scopes call a tool that needs `needed`? A token with no stockroom:* scope at all
 * (what today's clients get, because they do not ask for one) is limited by the person's role alone. A token
 * that carries one is limited to the highest of them: stockroom:read can only read, stockroom:write can read
 * and write, stockroom:admin can do everything the role allows.
 */
export function scopeAllows(tokenScopes: readonly string[], needed: Permission): boolean {
  const granted = tokenScopes.filter((s) => s.startsWith(SCOPE_PREFIX)).map((s) => s.slice(SCOPE_PREFIX.length)).filter((p): p is Permission => p in RANK);
  if (granted.length === 0) return !tokenScopes.some((s) => s.startsWith(SCOPE_PREFIX)); // only unknown stockroom:* scopes: nothing granted
  return Math.max(...granted.map((p) => RANK[p])) >= RANK[needed];
}

/**
 * The HTTP-level answer for a tools/call the token's scopes do not cover: 403 with the WWW-Authenticate
 * challenge that tells a client which scope to ask for (step-up). Returns null when the call may go on.
 * Anything that is not a readable tools/call is left to the MCP layer.
 */
export async function scopeChallenge(request: Request, tokenScopes: readonly string[]): Promise<Response | null> {
  if (request.method !== "POST") return null;
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }
  const calls = (Array.isArray(body) ? body : [body]) as { method?: unknown; params?: { name?: unknown } }[];
  for (const call of calls) {
    if (call?.method !== "tools/call" || typeof call.params?.name !== "string") continue;
    const name = call.params.name;
    if (!isKnownTool(name)) continue; // an unknown tool name is refused by the MCP layer
    const needed = TOOL_PERMISSION[name];
    if (scopeAllows(tokenScopes, needed)) continue;
    return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: `This connection's permissions do not include "${name}" (it needs ${scopeFor(needed)}). Reconnect and approve that permission.` }, id: null }), {
      status: 403,
      headers: { "content-type": "application/json", "www-authenticate": `Bearer error="insufficient_scope", scope="${scopeFor(needed)}"` },
    });
  }
  return null;
}

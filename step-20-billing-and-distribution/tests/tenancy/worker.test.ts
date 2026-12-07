// Cross-tenant tests through the whole Worker: real sign-in, real tokens, the real tenant
// router and tools, with a stand-in for the Postgres driver that records which database
// each query reached. Every attempt to cross from one company into another must fail.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { call, connectAs, connectToCompany, ORIGIN, signUpAndConnect, type Person, callConfirmed } from "../../test/workers/helpers";
import { calls, registry, savedSettings, tiers, wire } from "../../test/workers/stub-sql";
import { tenantKey } from "../../src/tenant";

const out = <T>(r: { structuredContent?: unknown }) => r.structuredContent as T;
const text = (r: { content?: unknown }) => JSON.stringify(r.content);

async function orgOf(userId: string): Promise<string> {
  const row = await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1 ORDER BY "createdAt" LIMIT 1').bind(userId).first<{ id: string }>();
  return String(row?.id);
}

/** A raw /mcp request, to see the HTTP status the door gives. */
const rawMcp = (token: string) =>
  call("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

let ada: Person; // admin of company A (shared tier)
let xena: Person; // admin of company X (enterprise tier: its own database)
let zed: Person; // admin of company Z (misconfigured enterprise tier)
let adaOrg: string;
let xenaOrg: string;
let zedOrg: string;

beforeAll(async () => {
  ada = await signUpAndConnect("ada-tenancy@example.com", "Ada Tenancy");
  xena = await signUpAndConnect("xena-tenancy@example.com", "Xena Tenancy");
  zed = await signUpAndConnect("zed-tenancy@example.com", "Zed Tenancy");
  adaOrg = await orgOf(ada.userId);
  xenaOrg = await orgOf(xena.userId);
  zedOrg = await orgOf(zed.userId);
  tiers.set(xenaOrg, { tier: "enterprise", db_binding: "HYPERDRIVE_ENTERPRISE" });
  tiers.set(zedOrg, { tier: "enterprise", db_binding: "HYPERDRIVE_NOT_ON_THE_LIST" });
});
beforeEach(() => {
  calls.length = 0;
  wire.length = 0;
  registry.length = 0;
});

describe("the tenant router", () => {
  it("sends a shared company to the shared database and an enterprise company to its own", async () => {
    await (await connectAs(ada)).callTool({ name: "list_orders", arguments: {} });
    await (await connectAs(xena)).callTool({ name: "list_orders", arguments: {} });
    // Billing (step 20) always reads the SHARED database, whichever tier the company is on; the data goes to the company's own.
    expect(calls.filter((c) => !c.text.includes("FROM plans p")).map((c) => [c.org, c.database])).toEqual([
      [adaOrg, "shared"],
      [xenaOrg, "enterprise"],
    ]);
    expect(calls.filter((c) => c.text.includes("FROM plans p")).every((c) => c.database === "shared")).toBe(true);
  });

  it("looks the tier up in the SHARED database, as the company itself, and caches it under the company's key", async () => {
    tiers.delete(xenaOrg); // forget the cached answer's source so the lookup runs again
    await env.CONFIG.delete(tenantKey({ orgId: xenaOrg }, "tier"));
    tiers.set(xenaOrg, { tier: "enterprise", db_binding: "HYPERDRIVE_ENTERPRISE" });
    await (await connectAs(xena)).callTool({ name: "list_orders", arguments: {} });
    expect(await env.CONFIG.get(tenantKey({ orgId: xenaOrg }, "tier"))).toContain("HYPERDRIVE_ENTERPRISE");
    // Ada's lookup (not yet cached) went to the shared database with her own company set.
    await (await connectAs(ada)).callTool({ name: "list_orders", arguments: {} });
    expect(registry.every((r) => r.database === "shared")).toBe(true);
    expect(registry.every((r) => r.org !== null)).toBe(true);
  });

  it("does not look the tier up again while it is cached", async () => {
    await (await connectAs(xena)).callTool({ name: "list_orders", arguments: {} });
    await (await connectAs(xena)).callTool({ name: "list_orders", arguments: {} });
    expect(registry).toHaveLength(0);
  });

  it("fails closed when a company's dedicated database is not configured: 503, and no query runs", async () => {
    const response = await rawMcp(zed.token);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("not configured");
    // Only the tier lookup ran. Nothing touched Z's data, in the shared database or anywhere else.
    expect(calls).toHaveLength(0);
    expect(registry.map((r) => r.org)).toEqual([zedOrg]);
  });
});

describe("the company comes only from the token", () => {
  it("ignores a company named in tool arguments", async () => {
    const client = await connectAs(ada);
    await client.callTool({ name: "list_orders", arguments: { org_id: xenaOrg, orgId: xenaOrg, company: xenaOrg } });
    expect(calls.map((c) => c.org)).toEqual([adaOrg]);
  });

  it("offers no tool that takes a company or user id, and no tool that switches company", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    for (const tool of tools) {
      const names = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      for (const forbidden of ["org_id", "orgId", "organization", "organizationId", "company", "company_id", "user_id", "userId", "tenant", "tenant_id"]) {
        expect(names).not.toContain(forbidden);
      }
      expect(tool.name).not.toMatch(/switch|set_active|change_company/);
    }
  });

  it("list_my_companies shows the person's own companies and says to reconnect to switch", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "list_my_companies", arguments: {} });
    const companies = out<{ companies: { name: string; current: boolean }[] }>(result).companies;
    expect(companies).toHaveLength(1);
    expect(companies[0]?.current).toBe(true);
    expect(text(result)).toContain("reconnect");
    expect(text(result)).not.toContain(adaOrg); // ids stay on the server
  });
});

describe("company settings and their cache", () => {
  it("reads from the database once, then from KV under org:<orgId>:settings", async () => {
    const client = await connectAs(ada);
    const first = out<{ source: string }>(await client.callTool({ name: "get_company_settings", arguments: {} }));
    expect(first.source).toBe("database");
    calls.length = 0;
    const second = out<{ source: string }>(await client.callTool({ name: "get_company_settings", arguments: {} }));
    expect(second.source).toBe("cache");
    expect(calls).toHaveLength(0);
    expect(await env.CONFIG.get(`org:${adaOrg}:settings`)).toContain("USD");
  });

  it("an admin's update is saved for their company only, and clears the cache", async () => {
    const client = await connectAs(ada);
    const saved = await client.callTool({ name: "update_company_settings", arguments: { currency: "PKR", sales_threshold: 5000 } });
    expect(saved.isError).toBeFalsy();
    expect(savedSettings.get(adaOrg)).toMatchObject({ currency: "PKR", sales_threshold: 5000, fiscal_year_start_month: 1 });
    expect(savedSettings.get(xenaOrg)).toBeUndefined();
    expect(await env.CONFIG.get(`org:${adaOrg}:settings`)).toBeNull();
    const again = out<{ settings: { currency: string }; source: string }>(await client.callTool({ name: "get_company_settings", arguments: {} }));
    expect(again).toMatchObject({ settings: { currency: "PKR" }, source: "database" });
  });

  it("another company's cache entry cannot be read, even if one is planted", async () => {
    await env.CONFIG.put(`org:${xenaOrg}:settings`, JSON.stringify({ currency: "ZZZ", fiscal_year_start_month: 9, sales_threshold: 1 }));
    const result = await (await connectAs(ada)).callTool({ name: "get_company_settings", arguments: {} });
    expect(text(result)).not.toContain("ZZZ");
    const own = out<{ settings: { currency: string } }>(await (await connectAs(xena)).callTool({ name: "get_company_settings", arguments: {} }));
    expect(own.settings.currency).toBe("ZZZ"); // Xena's own entry is still hers
  });

  it("rejects bad values before any SQL runs", async () => {
    const client = await connectAs(ada);
    calls.length = 0;
    for (const args of [{ currency: "dollars" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }, { currency: "usd" }]) {
      const rejected = await client.callTool({ name: "update_company_settings", arguments: args }).then((r) => r.isError === true).catch(() => true);
      expect(rejected).toBe(true);
    }
    const empty = await client.callTool({ name: "update_company_settings", arguments: {} });
    expect(empty.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("members: invite, accept, work, be refused, be removed", () => {
  let mia: Person; // signs up on her own, is invited to Ada's company
  let miaOrg: string;
  let miaInAda: Person; // a connection bound to Ada's company

  beforeAll(async () => {
    mia = await signUpAndConnect("mia-tenancy@example.com", "Mia Tenancy");
    miaOrg = await orgOf(mia.userId);
  });

  it("an admin invites by email; nothing happens until the invitee accepts", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "invite_member", arguments: { email: "Mia-Tenancy@Example.com" } });
    expect(result.isError).toBeFalsy();
    const { invitationId, acceptUrl } = out<{ invitationId: string; acceptUrl: string }>(result);
    expect(acceptUrl).toBe(`${ORIGIN}/accept-invitation?id=${invitationId}`);
    const before = await env.DB.prepare('SELECT 1 AS x FROM member WHERE "organizationId" = ?1 AND "userId" = ?2').bind(adaOrg, mia.userId).first();
    expect(before).toBeNull();
    // A second invitation for the same address is refused while one is pending.
    const again = await (await connectAs(ada)).callTool({ name: "invite_member", arguments: { email: "mia-tenancy@example.com" } });
    expect(again.isError).toBe(true);

    // Mia (signed in as herself) accepts with Better Auth's own endpoint, which checks her email.
    const accept = await call("/api/auth/organization/accept-invitation", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: mia.cookie, origin: ORIGIN },
      body: JSON.stringify({ invitationId }),
    });
    expect(accept.ok).toBe(true);
    const member = await env.DB.prepare('SELECT "role" AS role FROM member WHERE "organizationId" = ?1 AND "userId" = ?2').bind(adaOrg, mia.userId).first<{ role: string }>();
    expect(member?.role).toBe("member");
  });

  it("someone else cannot accept the invitation", async () => {
    const result = await (await connectAs(ada)).callTool({ name: "invite_member", arguments: { email: "not-xena@example.com" } });
    const { invitationId } = out<{ invitationId: string }>(result);
    const accept = await call("/api/auth/organization/accept-invitation", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: xena.cookie, origin: ORIGIN },
      body: JSON.stringify({ invitationId }),
    });
    expect(accept.ok).toBe(false);
    const member = await env.DB.prepare('SELECT 1 AS x FROM member WHERE "organizationId" = ?1 AND "userId" = ?2').bind(adaOrg, xena.userId).first();
    expect(member).toBeNull();
  });

  it("a person in two companies connects to one of them at a time, and sees which", async () => {
    // Her first connection speaks for her own company; to work in Ada's she reconnects and chooses it.
    const first = await (await connectAs(mia)).callTool({ name: "list_my_companies", arguments: {} });
    const names = out<{ companies: { name: string; current: boolean }[] }>(first).companies;
    expect(names).toHaveLength(2);
    expect(names.filter((c) => c.current)).toHaveLength(1);

    miaInAda = await connectToCompany(mia, adaOrg);
    const now = out<{ companies: { name: string; role: string; current: boolean }[] }>(await (await connectAs(miaInAda)).callTool({ name: "list_my_companies", arguments: {} }));
    expect(now.companies.find((c) => c.current)?.role).toBe("member");
    calls.length = 0;
    await (await connectAs(miaInAda)).callTool({ name: "list_orders", arguments: {} });
    expect(calls.map((c) => c.org)).toEqual([adaOrg]); // not her personal company, and nothing else
    expect(miaOrg).not.toBe(adaOrg);
  });

  it("a member may read settings but every admin tool refuses her, with no query run", async () => {
    const client = await connectAs(miaInAda);
    expect((await client.callTool({ name: "get_company_settings", arguments: {} })).isError).toBeFalsy();
    calls.length = 0;
    for (const [name, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "friend@example.com" }],
      ["remove_member", { email: "ada-tenancy@example.com" }],
      ["list_company_members", {}],
    ] as const) {
      const refused = await client.callTool({ name, arguments: args });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("403");
    }
    expect(calls).toHaveLength(0);
    expect(savedSettings.get(adaOrg)?.currency).toBe("PKR"); // unchanged by the refused attempt
  });

  it("a demoted admin loses admin tools on the very next call", async () => {
    const client = await connectAs(ada);
    expect((await client.callTool({ name: "list_company_members", arguments: {} })).isError).toBeFalsy();
    await env.DB.prepare('UPDATE member SET "role" = \'member\' WHERE "userId" = ?1 AND "organizationId" = ?2').bind(ada.userId, adaOrg).run();
    expect((await client.callTool({ name: "update_company_settings", arguments: { currency: "EUR" } })).isError).toBe(true);
    await env.DB.prepare('UPDATE member SET "role" = \'admin\' WHERE "userId" = ?1 AND "organizationId" = ?2').bind(ada.userId, adaOrg).run();
  });

  it("remove_member: same answer for a stranger as for a person in another company; no self-removal", async () => {
    const client = await connectAs(ada);
    const nobody = await callConfirmed(client, "remove_member", { email: "nobody-at-all@example.com" });
    const other = await callConfirmed(client, "remove_member", { email: "xena-tenancy@example.com" }); // exists, but in another company
    expect(nobody.isError && other.isError).toBe(true);
    expect(text(nobody).replace("nobody-at-all@example.com", "X")).toBe(text(other).replace("xena-tenancy@example.com", "X"));
    const self = await callConfirmed(client, "remove_member", { email: "ada-tenancy@example.com" });
    expect(self.isError).toBe(true);
    expect(text(self)).toContain("cannot remove yourself");
  });

  it("after removal, the removed member's connection is refused on the next call", async () => {
    expect((await rawMcp(miaInAda.token)).status).toBe(200);
    const removed = await callConfirmed(await connectAs(ada), "remove_member", { email: "mia-tenancy@example.com" });
    expect(removed.isError).toBeFalsy();
    const response = await rawMcp(miaInAda.token);
    expect(response.status).toBe(403);
    // Her own company is untouched: her other connection still works.
    expect((await rawMcp(mia.token)).status).toBe(200);
  });
});

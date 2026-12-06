import { env } from "cloudflare:workers";
import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth";
import { ORIGIN, call, connectAs, migrate, signUpAndConnect } from "./helpers";

const structured = <T>(r: { structuredContent?: unknown }) => r.structuredContent as T;

describe("the front door", () => {
  it("answers 401 with a pointer to the discovery metadata when there is no token", async () => {
    await migrate();
    const response = await call("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("oauth-protected-resource");
  });

  it("rejects a garbage token with 401", async () => {
    await migrate();
    const response = await call("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer not-a-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
  });

  it("publishes protected-resource metadata for /mcp", async () => {
    await migrate();
    const response = await call("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
    expect(metadata.authorization_servers.length).toBeGreaterThan(0);
  });

  it("publishes authorization-server metadata with PKCE, registration and client-ID metadata documents", async () => {
    await migrate();
    const response = await call("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.code_challenge_methods_supported).toContain("S256");
    expect(metadata.registration_endpoint).toBeTruthy();
    expect(metadata.client_id_metadata_document_supported).toBe(true);
  });

  it("serves the sign-in, company and consent pages with a strict security policy", async () => {
    for (const path of ["/sign-in", "/select-company", "/consent", "/signed-in"]) {
      const response = await call(path);
      expect(response.status).toBe(200);
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    }
  });
});

describe("signing in", () => {
  it("creates a personal company where the new user is admin", async () => {
    const ada = await signUpAndConnect("ada@example.com", "Ada");
    const row = await env.DB.prepare(
      'SELECT m."role" AS role, o."name" AS name FROM member m JOIN organization o ON o."id" = m."organizationId" WHERE m."userId" = ?1',
    )
      .bind(ada.userId)
      .first<{ role: string; name: string }>();
    expect(row?.role).toBe("admin");
    expect(row?.name).toContain("Ada");
  });

  it("puts the company in the access token", async () => {
    const ada = await signUpAndConnect("claims@example.com", "Claims");
    const payload = JSON.parse(atob(ada.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    expect(payload.sub).toBe(ada.userId);
    expect(typeof payload.org_id).toBe("string");
    expect(payload.aud).toContain(`${ORIGIN}/mcp`);
  });
});

describe("roles", () => {
  it("lets an admin list company members", async () => {
    const ada = await signUpAndConnect("admin@example.com", "Admin Person");
    const client = await connectAs(ada);
    const result = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBeFalsy();
    const members = structured<{ members: { email: string; role: string }[] }>(result).members;
    expect(members.map((m) => m.email)).toEqual(["admin@example.com"]);
    expect(members[0]?.role).toBe("admin");
  });

  it("refuses a member, and the change applies on the very next call", async () => {
    const ada = await signUpAndConnect("demote@example.com", "Demote");
    const client = await connectAs(ada);
    expect((await client.callTool({ name: "list_company_members", arguments: {} })).isError).toBeFalsy();

    // Demote in the database; the token is unchanged and still valid.
    await env.DB.prepare('UPDATE member SET "role" = ?1 WHERE "userId" = ?2').bind("member", ada.userId).run();

    const refused = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("403");
  });

  it("stops a removed member at the door on the next call", async () => {
    const ada = await signUpAndConnect("removed@example.com", "Removed");
    const client = await connectAs(ada);
    expect((await client.callTool({ name: "describe_schema", arguments: {} })).isError).toBeFalsy();

    await env.DB.prepare('DELETE FROM member WHERE "userId" = ?1').bind(ada.userId).run();

    const response = await call("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ada.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(403);
  });
});

describe("database schema", () => {
  it("migrations/0001_auth.sql matches what the Better Auth config needs (no drift)", async () => {
    await migrate();
    const { toBeCreated, toBeAdded } = await getMigrations(createAuth(env, ORIGIN).options);
    expect(toBeCreated).toEqual([]);
    expect(toBeAdded).toEqual([]);
  });
});

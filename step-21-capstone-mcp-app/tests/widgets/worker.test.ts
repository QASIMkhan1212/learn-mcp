// The screens through the whole Worker: which tools point at which ui:// page, what the page
// contains, and that the data behind every screen still goes through the tenant-scoped tools.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectAs, signUpAndConnect, type Person } from "../../test/workers/helpers";
import { calls, wire } from "../../test/workers/stub-sql";

const URIS = {
  get_my_plan: "ui://stockroom/plan-usage.html",
  list_products: "ui://stockroom/stock-table.html",
  get_purchase_order: "ui://stockroom/po-card.html",
  show_reorder_form: "ui://stockroom/reorder-form.html",
  show_inventory_dashboard: "ui://stockroom/inventory-dashboard.html",
} as const;

let ada: Person;
let adaOrg: string;
beforeAll(async () => {
  ada = await signUpAndConnect("ada-widgets@example.com", "Ada Widgets");
  adaOrg = String((await env.DB.prepare('SELECT "organizationId" AS id FROM member WHERE "userId" = ?1').bind(ada.userId).first<{ id: string }>())?.id);
});
beforeEach(() => {
  calls.length = 0;
  wire.length = 0;
});

describe("tools that show a screen", () => {
  it("point at their ui:// page, and only those five tools do", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    for (const tool of tools) {
      const meta = tool._meta as { ui?: { resourceUri?: string } } | undefined;
      expect(meta?.ui?.resourceUri, tool.name).toBe(URIS[tool.name as keyof typeof URIS]);
    }
  });

  it("keep a text answer behind every screen, for clients that show none", async () => {
    const client = await connectAs(ada);
    for (const [name, args] of [["list_products", {}], ["get_purchase_order", { po_id: 7 }], ["show_reorder_form", {}], ["show_inventory_dashboard", {}]] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBeFalsy();
      const text = (result.content as { type: string; text?: string }[]).find((b) => b.type === "text")?.text ?? "";
      expect(text.length, name).toBeGreaterThan(20);
      expect(result.structuredContent, name).toBeDefined();
    }
  });

  it("show_reorder_form is read-only, runs in a read-only transaction for the token's company, and never takes input", async () => {
    const client = await connectAs(ada);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "show_reorder_form");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys((tool?.inputSchema as { properties?: object }).properties ?? {})).toEqual([]);
    const result = await client.callTool({ name: "show_reorder_form", arguments: {} });
    expect(wire[0]?.text).toBe("BEGIN READ ONLY");
    expect(wire[1]?.params).toEqual([adaOrg]);
    const body = result.structuredContent as { suggestions: { sku: string }[]; currency: string };
    expect(body.suggestions[0]?.sku).toBe("RICE-5");
    for (const c of calls) expect(c.text).not.toContain(adaOrg);
  });

  it("create_purchase_order, the tool the form calls, shows no screen of its own and still creates in a write transaction", async () => {
    const client = await connectAs(ada);
    const { tools } = await client.listTools();
    expect((tools.find((t) => t.name === "create_purchase_order")?._meta as { ui?: unknown } | undefined)?.ui).toBeUndefined();
    const result = await client.callTool({ name: "create_purchase_order", arguments: { supplier_id: 1, lines: [{ product_id: 1, quantity: 2 }] } });
    expect(result.isError).toBeFalsy();
    expect(wire[0]?.text).toBe("BEGIN");
    expect(wire[1]?.params).toEqual([adaOrg]);
  });
});

describe("the ui:// pages", () => {
  it("are listed as MCP Apps pages", async () => {
    const { resources } = await (await connectAs(ada)).listResources();
    const apps = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(apps.map((r) => r.uri).sort()).toEqual(Object.values(URIS).sort());
    for (const r of apps) expect(r.mimeType).toBe("text/html;profile=mcp-app");
  });

  it("are one shared bundle, each stamped with its own screen, with no data and no outside address", async () => {
    const client = await connectAs(ada);
    const pages: Record<string, string> = {};
    for (const [tool, uri] of Object.entries(URIS)) {
      const read = await client.readResource({ uri });
      const content = read.contents[0] as { text?: string; mimeType?: string };
      expect(content.mimeType).toBe("text/html;profile=mcp-app");
      pages[tool] = content.text ?? "";
    }
    expect(pages.list_products).toContain('window.__WIDGET__="stock-table"');
    expect(pages.get_purchase_order).toContain('window.__WIDGET__="po-card"');
    expect(pages.show_reorder_form).toContain('window.__WIDGET__="reorder-form"');
    expect(pages.show_inventory_dashboard).toContain('window.__WIDGET__="inventory-dashboard"');
    expect(pages.get_my_plan).toContain('window.__WIDGET__="plan-usage"');
    for (const html of Object.values(pages)) {
      expect(html.startsWith("<!doctype html>")).toBe(true);
      // Self-contained: the sandbox blocks outside scripts, styles and images.
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<link[^>]+href=/i);
      expect(html).not.toMatch(/<img/i);
      // No company, user or row data is baked into the page (it is the same for everyone).
      expect(html).not.toContain(adaOrg);
      expect(html).not.toContain("ada-widgets@example.com");
      // Names the host contract the widget relies on, and no ChatGPT-only API.
      expect(html).toContain("ui/initialize");
      expect(html).not.toContain("window.openai");
      expect(html.length).toBeLessThan(1_200_000);
    }
    // Same bytes for everyone, apart from the stamp: the page cannot leak one company to another.
    const strip = (h: string) => h.replace(/window\.__WIDGET__="[a-z-]+"/, "");
    expect(strip(pages.list_products!)).toBe(strip(pages.show_reorder_form!));
  });

  it("serve the same page to a different company", async () => {
    const other = await signUpAndConnect("bea-widgets@example.com", "Bea Widgets");
    const a = await (await connectAs(ada)).readResource({ uri: URIS.list_products });
    const b = await (await connectAs(other)).readResource({ uri: URIS.list_products });
    expect((b.contents[0] as { text?: string }).text).toBe((a.contents[0] as { text?: string }).text);
  });
});

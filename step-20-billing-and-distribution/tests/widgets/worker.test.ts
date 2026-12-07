// The screens through the whole Worker: which tools point at which ui:// page, what the page
// contains, and that the data behind every screen still goes through the tenant-scoped tools.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectAs, signUpAndConnect, type Person } from "../../test/workers/helpers";
import { calls, wire } from "../../test/workers/stub-sql";

const URIS = {
  get_my_plan: "ui://stockroom/plan-usage.html",
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  show_dashboard: "ui://stockroom/dashboard.html",
  show_order_form: "ui://stockroom/order-form.html",
  show_report_task: "ui://stockroom/task-status.html",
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
  it("point at their ui:// page, and only those six tools do", async () => {
    const { tools } = await (await connectAs(ada)).listTools();
    for (const tool of tools) {
      const meta = tool._meta as { ui?: { resourceUri?: string } } | undefined;
      expect(meta?.ui?.resourceUri, tool.name).toBe(URIS[tool.name as keyof typeof URIS]);
    }
  });

  it("keep a text answer behind every screen, for clients that show none", async () => {
    const client = await connectAs(ada);
    for (const [name, args] of [["list_orders", {}], ["get_sales_summary", { group_by: "month" }], ["show_order_form", {}], ["show_dashboard", { period: "last_month", panels: ["kpis"] }]] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBeFalsy();
      const text = (result.content as { type: string; text?: string }[]).find((b) => b.type === "text")?.text ?? "";
      expect(text.length, name).toBeGreaterThan(20);
      expect(result.structuredContent, name).toBeDefined();
    }
  });

  it("show_order_form is read-only, runs in a read-only transaction for the token's company, and never takes input", async () => {
    const client = await connectAs(ada);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "show_order_form");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys((tool?.inputSchema as { properties?: object }).properties ?? {})).toEqual([]);
    const result = await client.callTool({ name: "show_order_form", arguments: {} });
    expect(wire[0]?.text).toBe("BEGIN READ ONLY");
    expect(wire[1]?.params).toEqual([adaOrg]);
    const body = result.structuredContent as { customers: { name: string }[]; products: { list_price: number }[]; truncated: boolean };
    expect(body.customers.map((c) => c.name)).toEqual(["Ada Traders", "Bright Mart"]);
    expect(body.products[0]?.list_price).toBe(12.5);
    for (const c of calls) expect(c.text).not.toContain(adaOrg);
  });

  it("create_order, the tool the form calls, shows no screen of its own and still creates in a write transaction", async () => {
    const client = await connectAs(ada);
    const { tools } = await client.listTools();
    expect((tools.find((t) => t.name === "create_order")?._meta as { ui?: unknown } | undefined)?.ui).toBeUndefined();
    const result = await client.callTool({ name: "create_order", arguments: { customer_id: 1, items: [{ product_id: 1, quantity: 2 }] } });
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
    expect(pages.list_orders).toContain('window.__WIDGET__="orders-table"');
    expect(pages.get_sales_summary).toContain('window.__WIDGET__="sales-chart"');
    expect(pages.show_order_form).toContain('window.__WIDGET__="order-form"');
    expect(pages.show_dashboard).toContain('window.__WIDGET__="dashboard"');
    expect(pages.show_report_task).toContain('window.__WIDGET__="task-status"');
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
    expect(strip(pages.list_orders!)).toBe(strip(pages.show_order_form!));
  });

  it("serve the same page to a different company", async () => {
    const other = await signUpAndConnect("bea-widgets@example.com", "Bea Widgets");
    const a = await (await connectAs(ada)).readResource({ uri: URIS.list_orders });
    const b = await (await connectAs(other)).readResource({ uri: URIS.list_orders });
    expect((b.contents[0] as { text?: string }).text).toBe((a.contents[0] as { text?: string }).text);
  });
});

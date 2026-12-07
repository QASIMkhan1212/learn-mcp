// The screens (MCP Apps). A tool points at a ui:// resource through _meta.ui.resourceUri; the
// host fetches the resource, shows it in a sandboxed iframe and passes it the tool's result.
// The page holds no data and no company: it is the same for everyone, and the data arrives
// through the tool, which is tenant-scoped. Only the standard ext-apps APIs are used, so the
// same page works in Claude and in ChatGPT.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_CSS, WIDGET_JS } from "./widgets/generated";

export const SCREENS = {
  ordersTable: { screen: "orders-table", uri: "ui://stockroom/orders-table.html", title: "Orders table" },
  salesChart: { screen: "sales-chart", uri: "ui://stockroom/sales-chart.html", title: "Sales chart" },
  taskStatus: { screen: "task-status", uri: "ui://stockroom/task-status.html", title: "Report progress" },
  dashboard: { screen: "dashboard", uri: "ui://stockroom/dashboard.html", title: "Sales dashboard" },
  planUsage: { screen: "plan-usage", uri: "ui://stockroom/plan-usage.html", title: "Plan and usage" },
  orderForm: { screen: "order-form", uri: "ui://stockroom/order-form.html", title: "Order form" },
} as const;

/** The page for one screen: the shared bundle, stamped with the screen to show. */
export function widgetHtml(screen: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Stockroom</title><style>${WIDGET_CSS}</style></head><body><div id="root"></div><script>window.__WIDGET__=${JSON.stringify(screen)};</script><script>${WIDGET_JS}</script></body></html>`;
}

export function registerWidgets(server: McpServer): void {
  for (const { screen, uri, title } of Object.values(SCREENS)) {
    registerAppResource(server, title, uri, { description: `${title}: an interactive screen for Stockroom's sales assistant.` }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: widgetHtml(screen) }],
    }));
  }
}

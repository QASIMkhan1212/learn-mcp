// One bundle, six screens. The server serves this same page under six ui:// addresses and
// stamps each with the screen it should show (window.__WIDGET__), so React and the ext-apps code
// are shipped once instead of five times.
import { createRoot } from "react-dom/client";
import { SalesDashboard } from "./dashboard";
import { OrderForm } from "./order-form";
import { PlanUsage } from "./plan-usage";
import { OrdersTable } from "./orders-table";
import { SalesChart } from "./sales-chart";
import { TaskStatus } from "./task-status";
import "./styles.css";

declare global {
  interface Window {
    __WIDGET__?: string;
  }
}

const SCREENS: Record<string, () => React.JSX.Element> = {
  "orders-table": OrdersTable,
  "sales-chart": SalesChart,
  "order-form": OrderForm,
  dashboard: SalesDashboard,
  "task-status": TaskStatus,
  "plan-usage": PlanUsage,
};
const Screen = SCREENS[window.__WIDGET__ ?? ""];
createRoot(document.getElementById("root")!).render(Screen ? <Screen /> : <p>Unknown screen.</p>);

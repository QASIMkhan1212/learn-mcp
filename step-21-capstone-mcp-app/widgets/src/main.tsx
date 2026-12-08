// One bundle, five screens. The server serves this same page under five ui:// addresses and stamps each with the
// screen it should show (window.__WIDGET__), so React and the ext-apps code are shipped once instead of five times.
import { createRoot } from "react-dom/client";
import { InventoryDashboard } from "./inventory-dashboard";
import { PlanUsage } from "./plan-usage";
import { PoCard } from "./po-card";
import { ReorderForm } from "./reorder-form";
import { StockTable } from "./stock-table";
import "./styles.css";

declare global {
  interface Window {
    __WIDGET__?: string;
  }
}

const SCREENS: Record<string, () => React.JSX.Element> = {
  "stock-table": StockTable,
  "reorder-form": ReorderForm,
  "po-card": PoCard,
  "inventory-dashboard": InventoryDashboard,
  "plan-usage": PlanUsage,
};
const Screen = SCREENS[window.__WIDGET__ ?? ""];
createRoot(document.getElementById("root")!).render(Screen ? <Screen /> : <p>Unknown screen.</p>);

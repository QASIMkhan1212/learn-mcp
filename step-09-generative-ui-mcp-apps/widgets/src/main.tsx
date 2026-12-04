// One bundle, three screens. The server serves this same page under three ui:// addresses and
// stamps each with the screen it should show (window.__WIDGET__), so React and the ext-apps code
// are shipped once instead of three times.
import { createRoot } from "react-dom/client";
import { OrderForm } from "./order-form";
import { OrdersTable } from "./orders-table";
import { SalesChart } from "./sales-chart";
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
};
const Screen = SCREENS[window.__WIDGET__ ?? ""];
createRoot(document.getElementById("root")!).render(Screen ? <Screen /> : <p>Unknown screen.</p>);

// One bundle, four screens. The server serves this same page under four ui:// addresses and
// stamps each with the screen it should show (window.__WIDGET__), so React and the ext-apps code
// are shipped once instead of four times.
import { createRoot } from "react-dom/client";
import { OrderForm } from "./order-form";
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
  "task-status": TaskStatus,
};
const Screen = SCREENS[window.__WIDGET__ ?? ""];
createRoot(document.getElementById("root")!).render(Screen ? <Screen /> : <p>Unknown screen.</p>);

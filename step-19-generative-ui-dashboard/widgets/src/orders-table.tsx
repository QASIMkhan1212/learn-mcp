import { useEffect, useState } from "react";
import { callTool, money, useWidget } from "./lib";
import { DataTable } from "./ui";

interface Order {
  order_id: number;
  ordered_at: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number | string;
}
interface OrdersResult {
  orders: Order[];
  nextCursor: string | null;
}

export function OrdersTable() {
  const { app, data, input, error } = useWidget<OrdersResult>("stockroom-orders-table");
  const [orders, setOrders] = useState<Order[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // A new result from the model replaces what is shown; "Next page" appends below it.
  useEffect(() => {
    if (data) {
      setOrders(data.orders);
      setNext(data.nextCursor);
    }
  }, [data]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading orders…</p>;

  const loadMore = async () => {
    if (!app || !next) return;
    setLoading(true);
    setProblem(null);
    // The same filters the model used, plus the cursor. The server re-checks the company.
    const result = await callTool<OrdersResult>(app, "list_orders", { ...(input ?? {}), cursor: next });
    setLoading(false);
    if (!result.ok) return setProblem(result.message);
    setOrders((current) => [...current, ...result.data.orders]);
    setNext(result.data.nextCursor);
  };

  // Tell the model which order the person means; it can then call get_order.
  const askAbout = (id: number) => {
    void app?.sendMessage({ role: "user", content: [{ type: "text", text: `Show me the lines of order #${id}.` }] }).catch(() => undefined);
  };

  return (
    <section aria-label="Orders">
      <h1>Orders</h1>
      {orders.length === 0 ? (
        <p className="muted empty">No orders match those filters.</p>
      ) : (
        <DataTable
          caption="Orders"
          rows={orders}
          rowKey={(o) => o.order_id}
          columns={[
            { header: "Order", cell: (o) => <button onClick={() => askAbout(o.order_id)} aria-label={`Ask about order ${o.order_id}`}>#{o.order_id}</button> },
            { header: "Date", cell: (o) => o.ordered_at },
            { header: "Customer", cell: (o) => o.customer },
            { header: "Lines", numeric: true, cell: (o) => o.lines },
            { header: "Units", numeric: true, cell: (o) => o.units },
            { header: "Total", numeric: true, cell: (o) => money(o.total) },
          ]}
        />
      )}
      <div className="row" style={{ marginTop: 8 }}>
        {next && <button onClick={loadMore} disabled={loading}>{loading ? "Loading…" : "Next page"}</button>}
        {problem && <span className="error" role="alert">{problem}</span>}
      </div>
    </section>
  );
}


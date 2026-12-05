import { useEffect, useState } from "react";
import { callTool, money, useWidget } from "./lib";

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
        <table>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">Lines</th>
              <th scope="col" className="num">Units</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.order_id}>
                <td><button onClick={() => askAbout(o.order_id)} aria-label={`Ask about order ${o.order_id}`}>#{o.order_id}</button></td>
                <td>{o.ordered_at}</td>
                <td>{o.customer}</td>
                <td className="num">{o.lines}</td>
                <td className="num">{o.units}</td>
                <td className="num">{money(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row" style={{ marginTop: 8 }}>
        {next && <button onClick={loadMore} disabled={loading}>{loading ? "Loading…" : "Next page"}</button>}
        {problem && <span className="error" role="alert">{problem}</span>}
      </div>
    </section>
  );
}


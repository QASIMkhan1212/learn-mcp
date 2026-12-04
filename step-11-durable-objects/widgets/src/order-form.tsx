import { useState } from "react";
import { callTool, money, useWidget } from "./lib";

interface Options {
  customers: { customer_id: number; name: string; city: string }[];
  products: { product_id: number; name: string; list_price: number | string }[];
}
interface Created {
  order: { order_id: number; customer: string; ordered_at: string };
  total: number;
}
interface Line {
  product_id: number | "";
  quantity: number;
}
const MAX_LINES = 20;

export function OrderForm() {
  const { app, data, error } = useWidget<Options>("stockroom-order-form");
  const [customer, setCustomer] = useState<number | "">("");
  const [lines, setLines] = useState<Line[]>([{ product_id: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Created | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the form…</p>;

  const price = (id: number | "") => Number(data.products.find((p) => p.product_id === id)?.list_price ?? 0);
  const total = lines.reduce((sum, l) => sum + price(l.product_id) * l.quantity, 0);
  const complete = customer !== "" && lines.every((l) => l.product_id !== "" && l.quantity >= 1 && l.quantity <= 10000);
  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const submit = async () => {
    if (!app || !complete || busy) return;
    setBusy(true);
    setProblem(null);
    // The widget never talks to the database. It asks the server's create_order tool, which checks
    // the sign-in and the company again, exactly as if the model had called it.
    const result = await callTool<Created>(app, "create_order", {
      customer_id: customer,
      items: lines.map((l) => ({ product_id: l.product_id, quantity: l.quantity })),
    });
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    setDone(result.data);
  };

  // After success the form is replaced, so a double click can never create a second order.
  if (done) {
    return (
      <section aria-live="polite">
        <h1 className="ok">Order #{done.order.order_id} created</h1>
        <p>{done.order.customer} on {done.order.ordered_at}, total {money(done.total)}.</p>
        <button onClick={() => { setDone(null); setLines([{ product_id: "", quantity: 1 }]); setCustomer(""); }}>New order</button>
      </section>
    );
  }

  return (
    // Deliberately NOT a <form>: the host's iframe sandbox lacks allow-forms, so a browser would
    // block a form submit before our code ran. A plain group and a click handler work everywhere.
    <div role="group" aria-label="New order">
      <h1>New order</h1>
      <label className="row" style={{ marginBottom: 8 }}>
        <span style={{ minWidth: 70 }}>Customer</span>
        <select value={customer} onChange={(e) => setCustomer(e.target.value === "" ? "" : Number(e.target.value))} required>
          <option value="">Choose…</option>
          {data.customers.map((c) => <option key={c.customer_id} value={c.customer_id}>{c.name} ({c.city})</option>)}
        </select>
      </label>
      {lines.map((line, i) => (
        <div className="row" key={i} style={{ marginBottom: 6 }}>
          <select aria-label={`Product, line ${i + 1}`} value={line.product_id} onChange={(e) => setLine(i, { product_id: e.target.value === "" ? "" : Number(e.target.value) })} required>
            <option value="">Product…</option>
            {data.products.map((p) => <option key={p.product_id} value={p.product_id}>{p.name} ({money(p.list_price)})</option>)}
          </select>
          <input aria-label={`Quantity, line ${i + 1}`} type="number" min={1} max={10000} step={1} value={line.quantity} style={{ width: 80 }} onChange={(e) => setLine(i, { quantity: Math.floor(Number(e.target.value)) })} />
          <span className="muted">{money(price(line.product_id) * line.quantity)}</span>
          {lines.length > 1 && <button type="button" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} aria-label={`Remove line ${i + 1}`}>Remove</button>}
        </div>
      ))}
      <div className="row" style={{ marginTop: 8 }}>
        <button type="button" onClick={() => setLines((ls) => [...ls, { product_id: "", quantity: 1 }])} disabled={lines.length >= MAX_LINES}>Add line</button>
        <strong style={{ marginLeft: "auto" }}>Total {money(total)}</strong>
        <button type="button" className="primary" onClick={() => void submit()} disabled={!complete || busy}>{busy ? "Creating…" : "Create order"}</button>
      </div>
      <p className="muted" style={{ marginBottom: 0 }}>Prices are today's list prices; the server copies them onto the order.</p>
      {problem && <p className="error" role="alert">{problem}</p>}
    </div>
  );
}


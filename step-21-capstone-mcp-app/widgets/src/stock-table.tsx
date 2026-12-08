import { useEffect, useState } from "react";
import { callTool, useWidget } from "./lib";
import { DataTable, StatusBadge } from "./ui";

interface Product { product_id: number; sku: string; name: string; supplier: string; on_hand: number; on_order: number; reorder_point: number; status: string }
interface Result { products: Product[]; nextCursor: string | null }

export function StockTable() {
  const { app, data, input, error } = useWidget<Result>("stockroom-stock-table");
  const [rows, setRows] = useState<Product[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // A new result from the model replaces what is shown; "Next page" appends below it.
  useEffect(() => {
    if (data) {
      setRows(data.products);
      setNext(data.nextCursor);
    }
  }, [data]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading stock…</p>;

  const loadMore = async () => {
    if (!app || !next) return;
    setLoading(true);
    setProblem(null);
    // The same filters the model used, plus the cursor. The server re-checks the company.
    const result = await callTool<Result>(app, "list_products", { ...(input ?? {}), cursor: next });
    setLoading(false);
    if (!result.ok) return setProblem(result.message);
    setRows((current) => [...current, ...result.data.products]);
    setNext(result.data.nextCursor);
  };
  // Hand the question to the assistant; it calls get_product itself.
  const askAbout = (p: Product) => {
    void app?.sendMessage({ role: "user", content: [{ type: "text", text: `Show me the history of ${p.sku} (${p.name}).` }] }).catch(() => undefined);
  };

  return (
    <section aria-label="Stock levels">
      <h1>Stock levels</h1>
      {rows.length === 0 ? (
        <p className="muted empty">No products match those filters.</p>
      ) : (
        <DataTable
          caption="Stock levels"
          rows={rows}
          rowKey={(p) => p.product_id}
          columns={[
            { header: "SKU", cell: (p) => <button onClick={() => askAbout(p)} aria-label={`Ask about ${p.sku}`}>{p.sku}</button> },
            { header: "Product", cell: (p) => p.name },
            { header: "Supplier", cell: (p) => p.supplier },
            { header: "On hand", numeric: true, cell: (p) => p.on_hand.toLocaleString() },
            { header: "Reorder at", numeric: true, cell: (p) => p.reorder_point.toLocaleString() },
            { header: "On order", numeric: true, cell: (p) => p.on_order.toLocaleString() },
            { header: "Status", cell: (p) => <StatusBadge status={p.status} /> },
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

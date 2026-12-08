import { useEffect, useMemo, useState } from "react";
import { callTool, money, useWidget } from "./lib";
import { Empty, Panel } from "./ui";

interface Suggestion { product_id: number; sku: string; name: string; supplier_id: number; supplier: string; unit_cost: number; on_hand: number; on_order: number; reorder_point: number; suggested_qty: number }
interface Result { suggestions: Suggestion[]; currency: string }
interface Created { po_id: number; total: number; lines: number }

/** One purchase order per supplier. The person edits quantities (0 leaves a product out); the server re-checks everything. */
export function ReorderForm() {
  const { app, data, error } = useWidget<Result>("stockroom-reorder-form");
  const [qty, setQty] = useState<Record<number, number>>({});
  const [busy, setBusy] = useState<number | null>(null);
  const [done, setDone] = useState<Record<number, string>>({});
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (data) setQty(Object.fromEntries(data.suggestions.map((s) => [s.product_id, s.suggested_qty])));
  }, [data]);
  const groups = useMemo(() => {
    const by = new Map<number, Suggestion[]>();
    for (const s of data?.suggestions ?? []) by.set(s.supplier_id, [...(by.get(s.supplier_id) ?? []), s]);
    return [...by.entries()];
  }, [data]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Checking what needs reordering…</p>;
  if (data.suggestions.length === 0) return <Empty>Nothing needs reordering: every product is above its reorder point.</Empty>;

  const create = async (supplierId: number, items: Suggestion[]) => {
    if (!app) return;
    const lines = items.map((s) => ({ product_id: s.product_id, quantity: qty[s.product_id] ?? 0 })).filter((l) => l.quantity > 0);
    if (lines.length === 0) return setProblem("Give at least one product a quantity above 0.");
    setBusy(supplierId);
    setProblem(null);
    const result = await callTool<Created>(app, "create_purchase_order", { supplier_id: supplierId, lines, note: "Created from the reorder form" });
    setBusy(null);
    if (!result.ok) return setProblem(result.message);
    setDone((d) => ({ ...d, [supplierId]: `Purchase order #${result.data.po_id} created: ${result.data.lines} line(s), total ${money(result.data.total)} ${data.currency}. It still needs approval.` }));
  };

  return (
    <main aria-label="Reorder form">
      <h1>Reorder</h1>
      {groups.map(([supplierId, items]) => {
        const total = items.reduce((sum, s) => sum + (qty[s.product_id] ?? 0) * s.unit_cost, 0);
        return (
          <Panel key={supplierId} title={items[0]?.supplier ?? "Supplier"} note={`${items.length} product(s) at or below their reorder point`}>
            <table>
              <thead><tr><th scope="col">Product</th><th scope="col" className="num">On hand</th><th scope="col" className="num">On order</th><th scope="col" className="num">Order</th></tr></thead>
              <tbody>
                {items.map((s) => (
                  <tr key={s.product_id}>
                    <td>{s.sku} · {s.name}</td>
                    <td className="num">{s.on_hand}</td>
                    <td className="num">{s.on_order}</td>
                    <td className="num">
                      <input type="number" min={0} max={100000} value={qty[s.product_id] ?? 0} aria-label={`Quantity of ${s.sku}`} style={{ width: 80 }}
                        onChange={(e) => setQty((q) => ({ ...q, [s.product_id]: Math.max(0, Math.min(100000, Math.floor(Number(e.target.value) || 0))) }))} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row" style={{ marginTop: 8 }}>
              <button onClick={() => create(supplierId, items)} disabled={busy !== null || done[supplierId] !== undefined}>{busy === supplierId ? "Creating…" : "Create purchase order"}</button>
              <span className="muted">Estimated total {money(total)} {data.currency}</span>
            </div>
            {done[supplierId] && <p className="ok" role="status">{done[supplierId]}</p>}
          </Panel>
        );
      })}
      {problem && <p className="error" role="alert">{problem}</p>}
    </main>
  );
}

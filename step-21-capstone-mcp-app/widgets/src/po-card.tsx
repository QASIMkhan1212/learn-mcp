import { useState } from "react";
import { callTool, money, useWidget } from "./lib";
import { DataTable, Panel, StatusBadge } from "./ui";

interface Line { line_no: number; sku: string; name: string; quantity: number; unit_cost: number; line_total: number }
interface Order { po_id: number; supplier: string; supplier_email: string; status: string; note: string; created_by: string; approved_by: string | null; created_at: string; total: number }
interface Result { order: Order; lines: Line[]; can_approve: boolean; can_cancel: boolean; approval_limit: number }

export function PoCard() {
  const { app, data, error } = useWidget<Result>("stockroom-po-card");
  const [status, setStatus] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the purchase order…</p>;
  const o = data.order;
  const shown = status ?? o.status;

  // Approving and cancelling ask the person to confirm, and that exchange belongs to the conversation: the button hands the
  // request to the assistant, which calls the tool and shows the confirmation. Receiving is an ordinary write, so it is direct.
  const ask = (text: string) => void app?.sendMessage({ role: "user", content: [{ type: "text", text }] }).catch(() => undefined);
  const receive = async () => {
    if (!app) return;
    setBusy(true);
    setProblem(null);
    const r = await callTool<{ units: number }>(app, "receive_purchase_order", { po_id: o.po_id });
    setBusy(false);
    if (!r.ok) return setProblem(r.message);
    setStatus("received");
  };

  return (
    <main aria-label={`Purchase order ${o.po_id}`}>
      <h1>Purchase order #{o.po_id}</h1>
      <p className="row"><strong>{o.supplier}</strong> <StatusBadge status={shown} /></p>
      <p className="muted note">Created {o.created_at.slice(0, 10)}{o.approved_by ? " · approved" : ""}</p>
      {o.note && <p className="note">Note: {o.note}</p>}
      <Panel title="Lines">
        <DataTable
          caption="Purchase order lines"
          rows={data.lines}
          rowKey={(l) => l.line_no}
          columns={[
            { header: "Product", cell: (l) => `${l.sku} · ${l.name}` },
            { header: "Qty", numeric: true, cell: (l) => l.quantity.toLocaleString() },
            { header: "Unit cost", numeric: true, cell: (l) => money(l.unit_cost) },
            { header: "Total", numeric: true, cell: (l) => money(l.line_total) },
          ]}
        />
        <p className="num"><strong>Total {money(o.total)}</strong></p>
      </Panel>
      <div className="row">
        {shown === "submitted" && data.can_approve && <button onClick={() => ask(`Approve purchase order #${o.po_id}.`)}>Approve…</button>}
        {shown === "submitted" && !data.can_approve && <span className="muted">Above the approval limit of {money(data.approval_limit)}: a manager must approve.</span>}
        {shown === "approved" && <button onClick={receive} disabled={busy}>{busy ? "Receiving…" : "Mark as received"}</button>}
        {(shown === "submitted" || shown === "approved") && data.can_cancel && <button onClick={() => ask(`Cancel purchase order #${o.po_id}.`)}>Cancel…</button>}
      </div>
      {problem && <p className="error" role="alert">{problem}</p>}
    </main>
  );
}

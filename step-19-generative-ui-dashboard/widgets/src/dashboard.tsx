// The dashboard screen: it holds no layout of its own. It draws whichever panels the model asked for, in the order
// asked, using the shared parts in ui.tsx. A panel type it does not know is skipped, so a newer server never breaks an
// older cached screen.
import { money, useWidget } from "./lib";
import { BarChart, DataTable, Empty, Kpi, KpiRow, Panel, Progress, StatusBadge, type Bar } from "./ui";

interface KpiItem { key: string; label: string; format: "money" | "number"; value: number; change_pct: number | null }
interface TopRow { label: string; revenue: number; orders: number; units: number }
interface DraftLine { product_id: number; product: string | null; quantity: number; unit_price: number | null; line_total: number | null }
interface Draft { customer: string | null; lines: DraftLine[]; total: number; expires_at: string }
interface ImportItem { import_id: string; status: string; total_rows: number; rows_done: number; rows_failed: number; note: string | null }
interface ReportItem { report_id: string; year: number; status: string; stage: string | null; created_at: string }
type PanelData =
  | { type: "kpis"; items: KpiItem[] }
  | { type: "revenue_trend"; points: { label: string; value: number }[] }
  | { type: "forecast"; status: "ok" | "not_enough_history"; points: { label: string; value: number; kind: "actual" | "forecast" }[]; method: string; note: string }
  | { type: "top_products" | "top_customers"; rows: TopRow[] }
  | { type: "draft_order"; draft: Draft | null }
  | { type: "imports"; items: ImportItem[] }
  | { type: "reports"; items: ReportItem[] };
interface Dashboard {
  period: { label: string; partial: boolean };
  currency: string;
  panels: PanelData[];
}

function Top({ title, rows, currency }: { title: string; rows: TopRow[]; currency: string }) {
  return (
    <Panel title={title}>
      {rows.length === 0 ? <Empty>No sales in this period.</Empty> : (
        <DataTable
          caption={title}
          rows={rows}
          rowKey={(r) => r.label}
          columns={[
            { header: "Name", cell: (r) => r.label },
            { header: "Orders", numeric: true, cell: (r) => r.orders },
            { header: `Revenue (${currency})`, numeric: true, cell: (r) => money(r.revenue) },
          ]}
        />
      )}
    </Panel>
  );
}

function PanelView({ panel, currency }: { panel: PanelData; currency: string }) {
  switch (panel.type) {
    case "kpis":
      return (
        <Panel title="Key numbers" note={`Money in ${currency}. Changes are against the previous period of the same length.`}>
          <KpiRow>{panel.items.map((k) => <Kpi key={k.key} label={k.label} value={k.value} format={k.format} changePct={k.change_pct} />)}</KpiRow>
        </Panel>
      );
    case "revenue_trend":
      return (
        <Panel title="Revenue by month">
          {panel.points.length === 0 ? <Empty>No sales in this period.</Empty> : <BarChart label="Revenue by month" bars={panel.points as Bar[]} show={money} />}
        </Panel>
      );
    case "forecast":
      return (
        <Panel title="Sales forecast" note={panel.method}>
          {panel.status === "ok" ? (
            <>
              <BarChart label="Revenue by month with forecast" bars={panel.points} show={money} />
              <p className="muted note">{panel.note}</p>
            </>
          ) : <Empty>{panel.note}</Empty>}
        </Panel>
      );
    case "top_products":
      return <Top title="Top products" rows={panel.rows} currency={currency} />;
    case "top_customers":
      return <Top title="Top customers" rows={panel.rows} currency={currency} />;
    case "draft_order":
      return (
        <Panel title="Your draft order">
          {!panel.draft ? <Empty>You have no draft order.</Empty> : (
            <>
              <p className="muted note">{panel.draft.customer ? `For ${panel.draft.customer}. ` : ""}Total {money(panel.draft.total)} {currency}. Expires {panel.draft.expires_at}.</p>
              <DataTable
                caption="Draft order lines"
                rows={panel.draft.lines}
                rowKey={(l) => l.product_id}
                columns={[
                  { header: "Product", cell: (l) => l.product ?? `#${l.product_id}` },
                  { header: "Qty", numeric: true, cell: (l) => l.quantity },
                  { header: "Total", numeric: true, cell: (l) => (l.line_total === null ? "–" : money(l.line_total)) },
                ]}
              />
            </>
          )}
        </Panel>
      );
    case "imports":
      return (
        <Panel title="Your bulk imports">
          {panel.items.length === 0 ? <Empty>You have not started any imports.</Empty> : (
            <DataTable
              caption="Bulk imports"
              rows={panel.items}
              rowKey={(i) => i.import_id}
              columns={[
                { header: "Status", cell: (i) => <StatusBadge status={i.status} /> },
                { header: "Progress", cell: (i) => <Progress done={i.rows_done + i.rows_failed} total={i.total_rows} label="Rows processed" /> },
                { header: "Failed", numeric: true, cell: (i) => i.rows_failed },
              ]}
            />
          )}
        </Panel>
      );
    case "reports":
      return (
        <Panel title="Sales reports">
          {panel.items.length === 0 ? <Empty>No sales reports have been started.</Empty> : (
            <DataTable
              caption="Sales report runs"
              rows={panel.items}
              rowKey={(r) => r.report_id}
              columns={[
                { header: "Year", cell: (r) => r.year },
                { header: "Status", cell: (r) => <StatusBadge status={r.status} /> },
                { header: "Started", cell: (r) => r.created_at.slice(0, 10) },
              ]}
            />
          )}
        </Panel>
      );
    default:
      return null;
  }
}

export function SalesDashboard() {
  const { data, error } = useWidget<Dashboard>("stockroom-dashboard");
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the dashboard…</p>;
  return (
    <main aria-label="Sales dashboard">
      <h1>{data.period.label}</h1>
      {data.period.partial && <p className="muted note">This period is still running, so its numbers will grow.</p>}
      <div className="dash">
        {data.panels.map((p, i) => <PanelView key={`${p.type}-${i}`} panel={p} currency={data.currency} />)}
      </div>
    </main>
  );
}

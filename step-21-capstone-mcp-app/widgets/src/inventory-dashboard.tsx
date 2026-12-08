import { money, useWidget } from "./lib";
import { BarChart, DataTable, Empty, Kpi, KpiRow, Panel, StatusBadge } from "./ui";

interface Data {
  days: number;
  currency: string;
  kpis: { stock_value: number; products: number; low_stock: number; out_of_stock: number; open_orders: number; open_order_value: number };
  orders_by_status: { status: string; count: number; total: number }[];
  flow: { day: string; inbound: number; outbound: number }[];
  attention: { product_id: number; sku: string; name: string; on_hand: number; on_order: number; reorder_point: number; status: string }[];
}

/** The manager's overview. No comparison figure exists for these numbers, so each KPI says so (changePct null) instead of inventing one. */
export function InventoryDashboard() {
  const { data, error } = useWidget<Data>("stockroom-inventory-dashboard");
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the dashboard…</p>;
  const k = data.kpis;
  const units = data.flow.reduce((s, f) => ({ in: s.in + f.inbound, out: s.out + f.outbound }), { in: 0, out: 0 });
  return (
    <main aria-label="Inventory dashboard">
      <h1>Inventory</h1>
      <KpiRow>
        <Kpi label={`Stock value (${data.currency})`} value={k.stock_value} format="money" changePct={null} />
        <Kpi label="Low stock" value={k.low_stock} format="number" changePct={null} />
        <Kpi label="Out of stock" value={k.out_of_stock} format="number" changePct={null} />
        <Kpi label="Open orders" value={k.open_orders} format="number" changePct={null} />
        <Kpi label={`Open order value (${data.currency})`} value={k.open_order_value} format="money" changePct={null} />
      </KpiRow>
      <div className="dash" style={{ marginTop: 12 }}>
        <Panel title="Purchase orders by status">
          <BarChart label="Purchase orders by status" bars={data.orders_by_status.map((s) => ({ label: s.status, value: s.count }))} show={(n) => String(n)} />
        </Panel>
        <Panel title={`Units moved, last ${data.days} days`} note={`${units.in.toLocaleString()} in, ${units.out.toLocaleString()} out (stock counts excluded)`}>
          {data.flow.length === 0 ? <Empty>No movements in this period.</Empty> : <BarChart label="Units moved per day" bars={[{ label: "In", value: units.in }, { label: "Out", value: units.out }]} show={(n) => n.toLocaleString()} />}
        </Panel>
        <Panel title="Needs attention" note="Stock plus units on order is at or below the reorder point">
          {data.attention.length === 0 ? <Empty>Nothing needs attention.</Empty> : (
            <DataTable
              caption="Products needing attention"
              rows={data.attention}
              rowKey={(p) => p.product_id}
              columns={[
                { header: "Product", cell: (p) => `${p.sku} · ${p.name}` },
                { header: "On hand", numeric: true, cell: (p) => p.on_hand },
                { header: "On order", numeric: true, cell: (p) => p.on_order },
                { header: "Status", cell: (p) => <StatusBadge status={p.status} /> },
              ]}
            />
          )}
        </Panel>
      </div>
      <p className="muted note">Values use each product's current unit cost. {money(k.stock_value)} {data.currency} across {k.products} products.</p>
    </main>
  );
}

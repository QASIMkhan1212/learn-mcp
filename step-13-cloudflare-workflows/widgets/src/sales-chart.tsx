import { useState } from "react";
import { money, useWidget } from "./lib";

interface Row {
  label: string;
  id: number | null;
  orders: number;
  units: number;
  revenue: number | string;
}
interface Summary {
  group_by: string;
  rows: Row[];
}
const METRICS = ["revenue", "units", "orders"] as const;
type Metric = (typeof METRICS)[number];

export function SalesChart() {
  const { data, error } = useWidget<Summary>("stockroom-sales-chart");
  const [metric, setMetric] = useState<Metric>("revenue");

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading sales…</p>;
  if (data.rows.length === 0) return <p className="muted empty">No sales match those dates.</p>;

  // Months arrive newest first; a chart reads oldest to newest.
  const rows = data.group_by === "month" ? [...data.rows].reverse() : data.rows;
  const value = (r: Row) => Number(r[metric]);
  const max = Math.max(...rows.map(value), 1);
  const show = (n: number) => (metric === "revenue" ? money(n) : n.toLocaleString());

  return (
    <section aria-label={`Sales by ${data.group_by}`}>
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
        <h1 style={{ margin: 0 }}>Sales by {data.group_by}</h1>
        <label className="row">
          <span className="muted">Show</span>
          <select value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
            {METRICS.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>
      </div>
      <ul className="bars">
        {rows.map((r) => (
          <li key={`${r.label}-${r.id ?? ""}`} className="bar-row">
            <span className="label" title={r.label}>{r.label}</span>
            {/* The number is always printed too, so the bar is never the only carrier of meaning. */}
            <span className="bar-track" aria-hidden="true"><span className="bar-fill" style={{ display: "block", width: `${(value(r) / max) * 100}%` }} /></span>
            <span className="num" style={{ fontVariantNumeric: "tabular-nums" }}>{show(value(r))}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}


import { useEffect, useState } from "react";
import { callTool, money, useWidget } from "./lib";

interface Report {
  report_id: string;
  status: string;
  stage: string | null;
  pages_read: number;
  year: number;
  note: string | null;
  summary: { orders: number; units: number; revenue: number; by_month: { month: string; orders: number; revenue: number }[]; top_products: { name: string; revenue: number }[]; top_customers: { name: string; revenue: number }[] } | null;
}
interface Status {
  report: Report;
  workflow_status: string | null;
}

// While a run is in one of these states something is still going to change, so the screen asks again.
const BUSY = new Set(["running", "needs_confirmation", "pending_approval"]);
const WORDS: Record<string, string> = {
  running: "Working on it",
  needs_confirmation: "Waiting for your confirmation",
  pending_approval: "Ready, waiting for a company admin to approve it",
  published: "Published",
  refused: "Not published",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function TaskStatus() {
  const { app, data, error } = useWidget<Status>("stockroom-task-status");
  const [latest, setLatest] = useState<Status | null>(null);
  const status = latest ?? data;

  // Ask the server again every few seconds while the run is unfinished. The screen holds no data of its
  // own: every answer comes through get_report_status, scoped to the caller's company.
  useEffect(() => {
    if (!app || !status || !BUSY.has(status.report.status)) return;
    const id = status.report.report_id;
    const timer = window.setTimeout(async () => {
      const next = await callTool<Status>(app, "get_report_status", { report_id: id });
      if (next.ok) setLatest(next.data);
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [app, status]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!status) return <p className="muted">Loading the report…</p>;
  const r = status.report;
  const s = r.summary;

  return (
    <section aria-label={`Sales report ${r.year}`}>
      <h1 style={{ margin: "0 0 4px" }}>Sales report {r.year}</h1>
      <p role="status" style={{ margin: "0 0 8px" }}>
        <strong>{WORDS[r.status] ?? r.status}</strong>
        {r.status === "running" && r.stage ? <span className="muted"> · {r.stage}</span> : null}
        {BUSY.has(r.status) ? <span className="muted"> · updating…</span> : null}
      </p>
      {r.note ? <p className="muted">{r.note}</p> : null}
      {r.status === "needs_confirmation" ? <p className="muted">Answer in your assistant: this large report is waiting for you to say yes or no.</p> : null}
      {s ? (
        <>
          <p style={{ margin: "8px 0" }}>
            <strong>{s.orders.toLocaleString()}</strong> orders · <strong>{s.units.toLocaleString()}</strong> units · revenue <strong>{money(s.revenue)}</strong>
          </p>
          <ul className="bars" aria-label="Revenue by month">
            {s.by_month.map((m) => {
              const max = Math.max(...s.by_month.map((x) => x.revenue), 1);
              return (
                <li key={m.month} className="bar-row">
                  <span className="label">{m.month}</span>
                  <span className="bar-track" aria-hidden="true"><span className="bar-fill" style={{ display: "block", width: `${(m.revenue / max) * 100}%` }} /></span>
                  <span className="num" style={{ fontVariantNumeric: "tabular-nums" }}>{money(m.revenue)}</span>
                </li>
              );
            })}
          </ul>
          <p className="muted" style={{ marginTop: 8 }}>
            Top product: {s.top_products[0]?.name ?? "none"} · Top customer: {s.top_customers[0]?.name ?? "none"}
          </p>
        </>
      ) : null}
    </section>
  );
}

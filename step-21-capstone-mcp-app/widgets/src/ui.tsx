// The widget library (step 19): the small parts every screen is built from, so a new screen is a composition, not a
// rewrite. Colours, fonts and radii come from the host through CSS variables (styles.css); nothing here hard-codes a
// colour, and meaning is never carried by colour alone (every bar prints its number, every change prints its sign).
import type { ReactNode } from "react";
import { money } from "./lib";

/** A titled block of a screen. `aria-label` lets a screen reader jump between panels. */
export function Panel({ title, note, children }: { title: string; note?: string | undefined; children: ReactNode }) {
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      {note && <p className="muted note">{note}</p>}
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted empty">{children}</p>;
}

export interface KpiProps {
  label: string;
  value: number;
  format: "money" | "number";
  changePct: number | null;
  /** What the change is measured against, for the screen reader and the tooltip. */
  against?: string;
}

/** One headline number with its change. The arrow, the sign and the words all say the same thing as the colour. */
export function Kpi({ label, value, format, changePct, against = "the previous period" }: KpiProps) {
  const shown = format === "money" ? money(value) : value.toLocaleString();
  const direction = changePct === null ? "none" : changePct > 0 ? "up" : changePct < 0 ? "down" : "flat";
  const words = changePct === null ? "no earlier figure to compare with" : `${changePct > 0 ? "up" : changePct < 0 ? "down" : "unchanged"}${changePct === 0 ? "" : ` ${Math.abs(changePct)}%`} on ${against}`;
  return (
    <div className="kpi" role="group" aria-label={`${label}: ${shown}, ${words}`}>
      <span className="muted kpi-label">{label}</span>
      <span className="kpi-value">{shown}</span>
      <span className={`kpi-change ${direction}`} title={`Compared with ${against}`}>
        {changePct === null ? "–" : `${direction === "up" ? "▲" : direction === "down" ? "▼" : "■"} ${changePct > 0 ? "+" : ""}${changePct}%`}
      </span>
    </div>
  );
}

export function KpiRow({ children }: { children: ReactNode }) {
  return <div className="kpis">{children}</div>;
}

export interface Column<T> {
  header: string;
  numeric?: boolean;
  cell: (row: T) => ReactNode;
}

export function DataTable<T>({ columns, rows, rowKey, caption }: { columns: Column<T>[]; rows: T[]; rowKey: (row: T) => string | number; caption?: string }) {
  return (
    <table>
      {caption && <caption className="sr-only">{caption}</caption>}
      <thead>
        <tr>{columns.map((c) => <th key={c.header} scope="col" className={c.numeric ? "num" : undefined}>{c.header}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={rowKey(row)}>{columns.map((c) => <td key={c.header} className={c.numeric ? "num" : undefined}>{c.cell(row)}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

export interface Bar {
  label: string;
  value: number;
  /** "forecast" bars are striped and say "forecast" in words, so they can never be mistaken for actuals. */
  kind?: "actual" | "forecast";
}

export function BarChart({ bars, show, label }: { bars: Bar[]; show: (n: number) => string; label: string }) {
  const max = Math.max(...bars.map((b) => b.value), 1);
  // Room for the words "(forecast)" so the marker is never cut off.
  const labelMin = bars.some((b) => b.kind === "forecast") ? 130 : 80;
  return (
    <ul className="bars" aria-label={label} style={{ ["--label-min" as string]: `${labelMin}px` }}>
      {bars.map((b) => (
        <li key={`${b.label}-${b.kind ?? "actual"}`} className="bar-row">
          <span className="label" title={b.label}>{b.label}{b.kind === "forecast" ? " (forecast)" : ""}</span>
          <span className="bar-track" aria-hidden="true"><span className={`bar-fill${b.kind === "forecast" ? " forecast" : ""}`} style={{ display: "block", width: `${(b.value / max) * 100}%` }} /></span>
          <span className="num" style={{ fontVariantNumeric: "tabular-nums" }}>{show(b.value)}</span>
        </li>
      ))}
    </ul>
  );
}

/** A progress meter that also says its numbers in words. */
export function Progress({ done, total, label }: { done: number; total: number; label: string }) {
  const percent = total === 0 ? 0 : Math.min(100, Math.round((done / total) * 100));
  return (
    <div className="row" role="img" aria-label={`${label}: ${done} of ${total}`}>
      <span className="bar-track" style={{ flex: 1, minWidth: 80 }} aria-hidden="true"><span className="bar-fill" style={{ display: "block", width: `${percent}%` }} /></span>
      <span className="num">{done}/{total}</span>
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  // The word is always printed; colour only reinforces it.
  const kind = ["ok", "received", "approved", "completed", "active"].includes(status) ? "ok" : ["out", "cancelled", "failed", "refused", "expired", "past_due"].includes(status) ? "error" : "muted";
  return <span className={kind}>{status.replaceAll("_", " ")}</span>;
}

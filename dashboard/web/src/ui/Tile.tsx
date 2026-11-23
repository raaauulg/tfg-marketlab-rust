// The tile of a study: the one component every metric tile is an instance of.
//
// Two arrangements of the same parts (design: «anatomía de la tesela»):
// - `row`, a cell of the strip of the dense layout: name and alert state | value and change | sparkline;
// - `list`, a row of the list of the book-focused layout: name and question | value | sparkline | alert state.
// The state of the alert is always an icon and a label, never colour alone; while an alert fires the tile sits on
// the warning surface. While the study warms up a thin bar at the bottom says how far it is.

import type { ReactElement, ReactNode } from "react";
import "./tile.css";

export type TileStatus = "good" | "warning" | "serious" | "critical";

export interface TileProps {
  label: string;
  /** Muted words after the label (the preset: «· en vivo»). */
  tag?: string;
  /** What the study answers, in a few words (list arrangement only). */
  question?: string;
  /** Formatted value; omit it while the study is warming up. */
  value?: string;
  unit?: string;
  /** Formatted, signed change and what it is measured against. */
  delta?: { text: string; reference: string };
  /** A sparkline or any other small graphic. */
  trend?: ReactNode;
  /** Alert state: an icon and its label. */
  status?: { kind: TileStatus; icon: ReactNode; label: string };
  /** An alert of the study is firing: the tile sits on the warning surface. */
  firing?: boolean;
  /** Warm-up: fraction done (0 to 1) and its label. */
  progress?: { fraction: number; label: string };
  layout?: "row" | "list";
  /** Full name, shown as the tooltip. */
  title?: string;
  /** Opens the panel of the study. */
  onSelect?: () => void;
  testId?: string;
}

export function Tile(props: TileProps): ReactElement {
  const { label, tag, question, value, unit, delta, trend, status, firing, progress, layout = "row", title, onSelect, testId } = props;
  const name = (
    <span className="ml-tile__label">
      {label}
      {tag && <span className="ml-tile__tag"> · {tag}</span>}
    </span>
  );
  const state = status && (
    <span className={`ml-tile__status ml-tile__status--${status.kind}`} title={status.label}>
      {status.icon}
      <span className="ml-tile__status-text">{status.label}</span>
    </span>
  );
  const figure = (
    <span className="ml-tile__value">
      {value ?? "–"}
      {unit !== undefined && <span className="ml-tile__unit">{unit}</span>}
    </span>
  );
  const bar = progress && (
    <span className="ml-tile__progress" role="progressbar" aria-valuemin={0} aria-valuemax={1} aria-valuenow={progress.fraction} aria-label={progress.label}>
      <span className="ml-tile__progress-bar" style={{ width: `${Math.round(Math.min(1, Math.max(0, progress.fraction)) * 100)}%` }} />
    </span>
  );
  return (
    <button
      type="button"
      className={`ml-tile ml-tile--${layout}${firing ? " ml-tile--firing" : ""}`}
      title={title}
      onClick={onSelect}
      data-testid={testId}
    >
      {layout === "row" ? (
        <>
          <span className="ml-tile__head">
            {name}
            {state}
          </span>
          <span className="ml-tile__figure">
            {figure}
            {delta && (
              <span className="ml-tile__delta">
                {delta.text} <span className="ml-tile__reference">{delta.reference}</span>
              </span>
            )}
          </span>
          <span className="ml-tile__trend">{trend}</span>
        </>
      ) : (
        <>
          <span className="ml-tile__head">
            {name}
            {question && <span className="ml-tile__question">{question}</span>}
          </span>
          {figure}
          <span className="ml-tile__trend">{trend}</span>
          {state}
        </>
      )}
      {bar}
    </button>
  );
}

// The tile of a study: the one component every metric tile is an instance of.
//
// Structure only for now (the studies arrive in a later milestone): label, value with its unit, change against
// a named reference, a slot for the sparkline, the state of its alert (always an icon slot and a label, never
// colour alone) and the warm-up progress while the study is not defined yet.

import type { ReactElement, ReactNode } from "react";
import "./tile.css";

export type TileStatus = "good" | "warning" | "serious" | "critical";

export interface TileProps {
  label: string;
  /** Formatted value; omit it while the study is warming up. */
  value?: string;
  unit?: string;
  /** Formatted, signed change and what it is measured against. */
  delta?: { text: string; reference: string };
  /** A sparkline or any other small graphic. */
  trend?: ReactNode;
  /** Alert state: an icon and its label. */
  status?: { kind: TileStatus; icon: ReactNode; label: string };
  /** Warm-up: fraction done (0 to 1) and its label. */
  progress?: { fraction: number; label: string };
  testId?: string;
}

export function Tile({ label, value, unit, delta, trend, status, progress, testId }: TileProps): ReactElement {
  return (
    <div className="ml-tile" data-testid={testId}>
      <span className="ml-tile__label">{label}</span>
      <span className="ml-tile__value">
        {value ?? "–"}
        {unit !== undefined && <span className="ml-tile__unit">{unit}</span>}
      </span>
      {delta && (
        <span className="ml-tile__delta">
          {delta.text} <span className="ml-tile__reference">{delta.reference}</span>
        </span>
      )}
      {trend !== undefined && <span className="ml-tile__trend">{trend}</span>}
      {status && (
        <span className={`ml-tile__status ml-tile__status--${status.kind}`}>
          {status.icon}
          {status.label}
        </span>
      )}
      {progress && (
        <span className="ml-tile__progress" role="progressbar" aria-valuemin={0} aria-valuemax={1} aria-valuenow={progress.fraction} aria-label={progress.label}>
          <span className="ml-tile__progress-bar" style={{ width: `${Math.round(Math.min(1, Math.max(0, progress.fraction)) * 100)}%` }} />
        </span>
      )}
    </div>
  );
}

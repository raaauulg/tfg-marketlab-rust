// Timeline of the Laboratorio: the whole session on one axis, with the warm-up, the window the comparison
// shows, the present instant, the injections already applied (filled) and those scheduled (hollow, joined to
// the present by a dashed line, the next one named).

import type { ReactElement } from "react";
import { useApp } from "../../app/appState";
import { useI18n } from "../../i18n";
import { describeAction } from "../../screens/lab/actions";
import { useLabSession } from "../../screens/lab/hooks";
import { sessionActions, useLab } from "../../screens/lab/labState";
import "../../screens/lab/lab.css";
import { rangeParams } from "../desk/OrderTicket";
import { usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";

/** Seconds of the visible window of the comparison, shared with «Market A against B» (its default). */
const VISIBLE_WINDOW_S = 180;

/** Round ticks of the session axis: 4 or 5 of them. */
export function sessionTicks(spanS: number): number[] {
  const step = [60, 120, 240, 300, 600, 900, 1200, 1800, 3600, 7200].find((s) => spanS / s <= 5) ?? 7200;
  const out: number[] = [];
  for (let s = 0; s <= spanS + 1e-9; s += step) out.push(s);
  return out;
}

/**
 * Where a label of the axis sits against its instant: centred on it, except near an end of the axis, where it leans
 * inwards so as not to be cut (the tick at the very end of the axis, when its extent is a whole number of steps,
 * ends at the right edge).
 */
export function labelLean(ns: number, spanNs: number): string {
  const at = spanNs > 0 ? ns / spanNs : 0;
  return at < 0.03 ? "none" : at > 0.97 ? "translateX(-100%)" : "translateX(-50%)";
}

function TimelinePanel(): ReactElement {
  const { t, fmt } = useI18n();
  const hello = useApp((state) => state.hello);
  void useLab((state) => state.actionEvents);
  const { storeA } = useLabSession();
  const nowNs = usePolled(() => storeA?.timeNs ?? 0, 250);
  const records = sessionActions();
  const warmupNs = hello?.session.warmup_ns ?? 0;
  const lastNs = records.reduce((max, record) => Math.max(max, record.atNs), 0);
  // The axis covers the session so far, the scheduled events and some room ahead, never past the horizon.
  const horizonNs = hello?.session.horizon_ns ?? Math.max(nowNs, 1);
  const spanNs = Math.min(horizonNs, Math.max(nowNs * 1.25, lastNs * 1.1, warmupNs * 1.5, 120e9));
  const x = (ns: number): string => `${Math.max(0, Math.min(100, (ns / spanNs) * 100))}%`;
  const lean = (ns: number): string => labelLean(ns, spanNs);
  const lot = storeA?.feed.lot_size ?? 1e-5;
  const future = records.filter((record) => record.atNs > nowNs);
  const next = future[0];
  const winFrom = Math.max(0, nowNs - VISIBLE_WINDOW_S * 1e9);
  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      subtitle={t("lab.timeline.subtitle")}
      legend={
        <span className="ml-lab-tl-key">
          <span className="ml-lab-key">
            <span className="ml-lab-key__warm" />
            {t("lab.timeline.warmup")}
          </span>
          <span className="ml-lab-key">
            <span className="ml-lab-key__window" />
            {t("lab.timeline.visible")}
          </span>
          <span className="ml-lab-key">
            <span className="ml-lab-key__dash" />
            {t("lab.timeline.scheduled")}
          </span>
        </span>
      }
    >
      <div className="ml-lab-tl" data-testid="lab-timeline">
        <div className="ml-lab-tl__axis" />
        {warmupNs > 0 && <div className="ml-lab-tl__warm" style={{ width: x(warmupNs) }} />}
        <div className="ml-lab-tl__window" style={{ left: x(winFrom), width: `calc(${x(nowNs)} - ${x(winFrom)})` }} />
        {next && <div className="ml-lab-tl__future" style={{ left: x(nowNs), width: `calc(${x(next.atNs)} - ${x(nowNs)})` }} />}
        <div className="ml-lab-tl__now" style={{ left: x(nowNs) }} />
        {records.map((record, i) => {
          const what = describeAction(record.action, lot);
          return (
            <span
              key={`${record.atNs}-${i}`}
              className={`ml-lab-tl__event${record.atNs > nowNs ? " ml-lab-tl__event--future" : ""}`}
              style={{ left: x(record.atNs) }}
              title={`${fmt.clock(record.atNs, 1)} · ${t(what.key, rangeParams(fmt, what.params))}`}
              data-testid="timeline-event"
            />
          );
        })}
        {next && (
          <span className={`ml-lab-tl__next${next.atNs / spanNs > 0.7 ? " ml-lab-tl__next--left" : ""}`} style={{ left: x(next.atNs) }}>
            {t(describeAction(next.action, lot).key, rangeParams(fmt, describeAction(next.action, lot).params))}
          </span>
        )}
        {sessionTicks(spanNs / 1e9)
          .filter((s) => Math.abs(s * 1e9 - nowNs) / spanNs > 0.09)
          .map((s) => (
            <span key={s} className="ml-lab-tl__tick" style={{ left: x(s * 1e9), transform: lean(s * 1e9) }}>
              {fmt.clock(s * 1e9, 0)}
            </span>
          ))}
        <span className="ml-lab-tl__nowlabel" style={{ left: x(nowNs), transform: lean(nowNs) }} data-testid="timeline-now">
          {fmt.clock(nowNs, 0)}
        </span>
        {records.length === 0 && <span className="ml-lab-tl__empty">{t("lab.timeline.empty")}</span>}
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "lab-timeline",
  title: "lab.timeline.title",
  Component: TimelinePanel,
};

export default plugin;

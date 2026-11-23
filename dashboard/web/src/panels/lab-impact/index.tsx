// Impact A − B: what was done to A measured against its twin at the same instant (definitions in
// `screens/lab/impact.ts` and in the help of the panel): Δmid, the cost of the own order, the spread, the depth
// within 1 bp and the recovery time, since the latest injection (since t = 0 when only parameters differ).

import { useMemo, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { describeAction, type ActionRecord } from "../../screens/lab/actions";
import { durationText, useLabSession } from "../../screens/lab/hooks";
import { bars, deltaMidBp, difference, indexAt, meanAndMax, minimum, niceLimit, orderCost, recoveryTime, type Fill, type OrderCost } from "../../screens/lab/impact";
import { sessionActions, useLab } from "../../screens/lab/labState";
import { seriesOf, type FeedSeries } from "../../screens/lab/series";
import "../../screens/lab/lab.css";
import type { FeedStore } from "../../core/store";
import { trackerOf } from "../inventory-pnl/tracker";
import { rangeParams } from "../desk/OrderTicket";
import { usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import { commonEnd } from "../lab-ab";

/** Bars per small chart, and the stretch of session they cover (the default window of the comparison). */
const BAR_COUNT = 45;
const BARS_WINDOW_S = 180;

interface Cell {
  name: string;
  value: string;
  unit: string;
  caption: string;
  bars?: Float64Array;
  levels?: Array<{ label: string; share: number; value: string }>;
  testId: string;
}

/** The paired series of A and B over `[fromQ, toQ]`. */
function paired(a: FeedSeries, b: FeedSeries, fromQ: number, toQ: number, quantumNs: number) {
  const n = Math.max(0, toQ - fromQ + 1);
  const tNs = new Float64Array(n);
  const out = {
    tNs,
    midA: new Float64Array(n),
    midB: new Float64Array(n),
    spreadA: new Float64Array(n),
    spreadB: new Float64Array(n),
    depth1A: new Float64Array(n),
    depth1B: new Float64Array(n),
  };
  for (let i = 0; i < n; i++) {
    const q = fromQ + i;
    tNs[i] = (q + 1) * quantumNs;
    const sa = a.slot(q);
    const sb = b.slot(q);
    out.midA[i] = sa >= 0 ? a.mid[sa] : Number.NaN;
    out.midB[i] = sb >= 0 ? b.mid[sb] : Number.NaN;
    out.spreadA[i] = sa >= 0 ? a.spread[sa] : Number.NaN;
    out.spreadB[i] = sb >= 0 ? b.spread[sb] : Number.NaN;
    out.depth1A[i] = sa >= 0 ? a.depth1[sa] : Number.NaN;
    out.depth1B[i] = sb >= 0 ? b.depth1[sb] : Number.NaN;
  }
  return out;
}

/** The fills of the own desk that belong to an order: same side, from its boundary on, within 5 s. */
const costs = new WeakMap<FeedStore, Map<string, OrderCost>>();

/** The costs of the orders of A already worked out, by order. */
function costsOf(store: FeedStore): Map<string, OrderCost> {
  let known = costs.get(store);
  if (!known) {
    known = new Map();
    costs.set(store, known);
  }
  return known;
}

function fillsOf(store: FeedStore, record: ActionRecord): Fill[] {
  const tracker = trackerOf(store);
  const side = Number(record.action.side) > 0 ? 1 : -1;
  const base = store.feed.price_base;
  return tracker.fills
    .filter((fill) => fill.side === side && fill.tsNs >= record.boundaryNs && fill.tsNs <= record.boundaryNs + 5e9 && !fill.maker)
    .map((fill) => ({ tsNs: fill.tsNs, side, lots: fill.lots, price: base + fill.price }));
}

function computeCells(t: Translate, fmt: Formatters, storeA: FeedStore, a: FeedSeries, b: FeedSeries, records: readonly ActionRecord[]): { cells: Cell[]; since: string } | null {
  const end = commonEnd(a, b);
  if (end < 0) return null;
  const quantumNs = storeA.quantumNs;
  const nowNs = (end + 1) * quantumNs;
  const applied = records.filter((record) => record.atNs <= nowNs);
  const last = applied[applied.length - 1];
  const eventNs = last ? last.atNs : 0;
  const fromQ = Math.max(a.firstQ, b.firstQ, Math.min(Math.floor(eventNs / quantumNs), end - Math.round((BARS_WINDOW_S * 1e9) / quantumNs)));
  const series = paired(a, b, fromQ, end, quantumNs);
  const dMid = deltaMidBp(series);
  const start = indexAt(series.tNs, eventNs);
  const lot = storeA.feed.lot_size;
  const nowD = dMid[dMid.length - 1];
  const low = minimum(dMid, series.tNs, start);
  const barsFrom = Math.max(0, dMid.length - Math.round((BARS_WINDOW_S * 1e9) / quantumNs));
  const recent = (values: Float64Array) => values.subarray(barsFrom);

  const spreadD = difference(series.spreadA, series.spreadB);
  const spread = meanAndMax(spreadD, start);
  const maxA = meanAndMax(series.spreadA, start).max;
  const maxB = meanAndMax(series.spreadB, start).max;
  const depthD = difference(series.depth1A, series.depth1B);
  const depthLow = minimum(depthD, series.tNs, start);
  const recovery = last ? recoveryTime(dMid, series.tNs, eventNs) : { state: "unknown" as const };
  const what = (record: ActionRecord) => {
    const text = describeAction(record.action, lot);
    return t(text.key, rangeParams(fmt, text.params));
  };

  const order = [...applied].reverse().find((record) => record.kind === "large_order");
  let cost: Cell = { name: t("lab.impact.cost"), value: "–", unit: t("lab.unit.bp"), caption: t("lab.impact.cost.none"), testId: "impact-cost" };
  if (order) {
    // The mid on arrival: A's just before the boundary, or B's (the same market without the order) when A starts
    // later, as after the swap that gives a session its seat.
    const q = Math.floor(order.boundaryNs / quantumNs) - 1;
    const sa = a.slot(q);
    const sb = b.slot(q) >= 0 ? b.slot(q) : b.slot(q + 1);
    const arrival = sa >= 0 && a.mid[sa] > 0 ? a.mid[sa] : sb >= 0 ? b.mid[sb] : Number.NaN;
    const side = Number(order.action.side) > 0 ? 1 : -1;
    // Once known, the cost of an order is kept: a later swap (a shock) starts the store again, and its fills with it.
    const known = costsOf(storeA);
    const key = `${order.boundaryNs}|${String(order.action.side)}|${String(order.action.qty)}|${String(order.action.limit_price ?? "")}`;
    const result = orderCost(fillsOf(storeA, order), side, arrival) ?? known.get(key) ?? null;
    if (result) known.set(key, result);
    const top = result ? Math.max(...result.levels.map((level) => level.lots)) : 1;
    cost = {
      ...cost,
      value: result ? fmt.fixed(result.bp, 2) : "–",
      caption: t("lab.impact.cost.caption", { what: t(side > 0 ? "lab.impact.cost.buy" : "lab.impact.cost.sell", { qty: fmt.compact(Number(order.action.qty) * lot, 4) }) }),
      levels: result?.levels.slice(0, 3).map((level, i) => ({ label: t("lab.impact.level", { n: i + 1 }), share: level.lots / top, value: fmt.fixed(level.lots * lot, 3) })),
    };
  }
  const recoveries = applied.slice(-2).map((record) => {
    const r = recoveryTime(dMid, series.tNs, record.atNs);
    return { record, seconds: r.state === "recovered" ? r.seconds : r.state === "pending" ? r.sinceSeconds : Number.NaN, done: r.state === "recovered" };
  });
  const longest = Math.max(1, ...recoveries.map((r) => (Number.isFinite(r.seconds) ? r.seconds : 0)));

  const cells: Cell[] = [
    {
      name: t("lab.impact.dmid"),
      value: Number.isFinite(nowD) ? fmt.signed(nowD, 2) : "–",
      unit: t("lab.unit.bp"),
      caption: Number.isFinite(low.value) ? t("lab.impact.dmid.caption", { v: fmt.signed(low.value, 2), t: fmt.clock(low.tNs, 0) }) : "",
      bars: bars(recent(dMid), BAR_COUNT, niceLimit(recent(dMid), 1)),
      testId: "impact-dmid",
    },
    cost,
    {
      name: t("lab.impact.spread"),
      value: Number.isFinite(spread.mean) ? fmt.signed(spread.mean, 1) : "–",
      unit: t("lab.impact.spread.unit"),
      caption: Number.isFinite(maxA) ? t("lab.impact.spread.caption", { a: fmt.integer(maxA), b: fmt.integer(maxB) }) : "",
      bars: bars(recent(spreadD), BAR_COUNT, niceLimit(recent(spreadD), 1)),
      testId: "impact-spread",
    },
    {
      name: t("lab.impact.depth1"),
      value: Number.isFinite(depthD[depthD.length - 1]) ? fmt.signed(depthD[depthD.length - 1] * lot, 1) : "–",
      unit: storeA.feed.base ?? t("unit.base"),
      caption: Number.isFinite(depthLow.value) ? t("lab.impact.depth1.caption", { v: fmt.signed(depthLow.value * lot, 1), unit: storeA.feed.base ?? t("unit.base"), t: fmt.clock(depthLow.tNs, 0) }) : "",
      bars: bars(recent(depthD), BAR_COUNT, niceLimit(recent(depthD), 1 / lot)),
      testId: "impact-depth",
    },
    {
      name: t("lab.impact.recovery"),
      value: recovery.state === "recovered" ? fmt.fixed(recovery.seconds, 0) : recovery.state === "pending" ? t("lab.impact.recovery.pending") : "–",
      unit: recovery.state === "recovered" ? "s" : "",
      caption: recovery.state === "pending" ? t("lab.impact.recovery.pendingCaption", { t: durationText(t, fmt, recovery.sinceSeconds) }) : t("lab.impact.recovery.caption"),
      levels: recoveries.map((r) => ({
        label: t(`lab.impact.kind.${r.record.kind as "large_order"}`),
        share: Number.isFinite(r.seconds) ? r.seconds / longest : 0,
        value: Number.isFinite(r.seconds) ? `${r.done ? "" : "≥ "}${durationText(t, fmt, r.seconds)}` : "–",
      })),
      testId: "impact-recovery",
    },
  ];
  return { cells, since: last ? t("lab.impact.since", { what: what(last) }) : t("lab.impact.sinceStart") };
}

function ImpactPanel(): ReactElement {
  const { t, fmt } = useI18n();
  const hello = useApp((state) => state.hello);
  const events = useLab((state) => state.actionEvents);
  const { twin, storeA, storeB } = useLabSession();
  const a = useMemo(() => (storeA ? seriesOf(storeA) : null), [storeA]);
  // The fills of the desk are followed from the start, so the cost of an order can be measured when it comes.
  useMemo(() => storeA && trackerOf(storeA), [storeA]);
  const b = useMemo(() => (storeB ? seriesOf(storeB) : null), [storeB]);
  const records = useMemo(() => sessionActions(), [hello, events]);
  const view = usePolled(() => (storeA && a && b ? computeCells(t, fmt, storeA, a, b, records) : null), 500);
  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      subtitle={view?.since ?? t("lab.impact.subtitle")}
      legend={
        <span className="ml-lab-tl-key">
          <span className="ml-lab-key">
            <span className="ml-lab-key__pos" />
            {t("lab.impact.positive")}
          </span>
          <span className="ml-lab-key">
            <span className="ml-lab-key__neg" />
            {t("lab.impact.negative")}
          </span>
        </span>
      }
    >
      {!twin || !view ? (
        <p className="ml-lab-empty" data-testid="impact-empty">
          {twin ? t("lab.ab.waiting") : t("lab.impact.noTwin")}
        </p>
      ) : (
        <div className="ml-lab-impact" data-testid="lab-impact">
          {view.cells.map((cell) => (
            <div key={cell.testId} className="ml-lab-impact__cell" data-testid={cell.testId}>
              <span className="ml-lab-impact__name">{cell.name}</span>
              <span className="ml-lab-impact__figure">
                <span className="ml-lab-impact__value">{cell.value}</span>
                {cell.unit && <span className="ml-lab-impact__unit">{cell.unit}</span>}
              </span>
              <span className="ml-lab-impact__caption">{cell.caption}</span>
              {cell.bars && (
                <span className="ml-lab-bars" aria-hidden>
                  {Array.from(cell.bars, (v, i) => (
                    <span key={i} className="ml-lab-bars__slot">
                      {Number.isFinite(v) && Math.abs(v) > 0.004 && (
                        <span className={`ml-lab-bars__bar ml-lab-bars__bar--${v >= 0 ? "pos" : "neg"}`} style={v >= 0 ? { bottom: "50%", height: `${Math.max(1.2, v * 50)}%` } : { top: "50%", height: `${Math.max(1.2, -v * 50)}%` }} />
                      )}
                    </span>
                  ))}
                </span>
              )}
              {cell.levels && (
                <span className="ml-lab-levels">
                  {cell.levels.map((level) => (
                    <span key={level.label} className="ml-lab-levels__row">
                      <span className="ml-lab-levels__label">{level.label}</span>
                      <span className="ml-lab-levels__bar" style={{ ["--share" as string]: `${Math.round(level.share * 100)}%` }} />
                      <span className="ml-lab-levels__value">{level.value}</span>
                    </span>
                  ))}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "impact",
  title: "lab.impact.title",
  Component: ImpactPanel,
};

export default plugin;

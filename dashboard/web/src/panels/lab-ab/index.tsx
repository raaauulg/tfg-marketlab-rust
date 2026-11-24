// Market A against B: the touch and the depth of A and of its twin B side by side (mid, spread, depth within 1
// and 5 bp, with A − B), and the books of both as heat maps on one price axis and one colour scale. Without a
// twin it says what B would be and offers to create it (`fork`, protocol §3.2).

import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { useSessionModel } from "../../app/sessionModel";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { describeAction, type ActionRecord } from "../../screens/lab/actions";
import { useLabSession, useRefusalText } from "../../screens/lab/hooks";
import { appliedOverrides, catalog, sessionActions, useLab } from "../../screens/lab/labState";
import { noAnswerText } from "../../screens/lab/refusals";
import { seriesOf, type FeedSeries } from "../../screens/lab/series";
import "../../screens/lab/lab.css";
import { Button, Select } from "../../ui";
import { rangeParams } from "../desk/OrderTicket";
import { paramName, valueText } from "../lab-parameters";
import { Legend } from "../shared/Legend";
import { usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { AbRenderer, type AbMark } from "./renderer";

export const AB_WINDOWS_S = [60, 180, 300, 600];

/** The latest quantum both series have, or −1. */
export function commonEnd(a: FeedSeries, b: FeedSeries | null): number {
  const end = b ? Math.min(a.endQ, b.endQ) : a.endQ;
  return end > 0 ? end - 1 : -1;
}

/** Marks of the injections of A, with their text and the span they cover. */
export function marksOf(records: readonly ActionRecord[], t: Translate, fmt: Formatters, lotSize: number): AbMark[] {
  return records.map((record) => {
    const what = describeAction(record.action, lotSize);
    const duration = typeof record.action.duration_ns === "number" ? (record.action.duration_ns as number) : Number.NaN;
    return { record, label: t(what.key, rangeParams(fmt, what.params)), endNs: Number.isFinite(duration) ? record.atNs + duration : Number.NaN };
  });
}

/** A few words on what makes A differ: the overrides, by name and value. */
export function overridesSummary(t: Translate, fmt: Formatters, overrides: Record<string, number>): string {
  const specs = catalog();
  const parts: string[] = [];
  for (const [id, value] of Object.entries(overrides)) {
    const spec = specs.find((candidate) => candidate.id === id);
    parts.push(spec ? `${paramName(t, spec).name} ${valueText(fmt, spec, value)}` : `${id} ${fmt.compact(value, 4)}`);
  }
  return parts.slice(0, 4).join(" · ") + (parts.length > 4 ? " …" : "");
}

interface Kpi {
  a: string;
  b: string;
  d: string;
}

function AbPanel(): ReactElement {
  const { t, fmt } = useI18n();
  const model = useSessionModel().short;
  const refusal = useRefusalText();
  const hello = useApp((state) => state.hello);
  const events = useLab((state) => state.actionEvents);
  const forkOutcome = useLab((state) => state.fork);
  const { interactive, twin, storeA, storeB } = useLabSession();
  const [windowS, setWindowS] = useState(180);
  const seriesA = useMemo(() => (storeA ? seriesOf(storeA) : null), [storeA]);
  const seriesB = useMemo(() => (storeB ? seriesOf(storeB) : null), [storeB]);
  const { containerRef, renderer } = useRenderer((container) => new AbRenderer(container, t, fmt), []);
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => {
    if (renderer && storeA) renderer.setWindowSeconds(windowS, storeA.quantumNs);
  }, [renderer, windowS, storeA]);
  useEffect(() => {
    renderer?.setFeeds(storeA && seriesA ? { store: storeA, series: seriesA } : null, storeB && seriesB ? { store: storeB, series: seriesB } : null);
  }, [renderer, storeA, storeB, seriesA, seriesB]);
  const records = useMemo(() => sessionActions(), [hello, events]);
  useEffect(() => {
    if (!renderer || !storeA) return;
    renderer.setMarks(marksOf(records, t, fmt, storeA.feed.lot_size), storeB ? t("lab.ab.bNoEvents") : "");
  }, [renderer, records, t, fmt, storeA, storeB]);

  const kpis = usePolled((): Kpi[] | null => {
    if (!storeA || !seriesA) return null;
    const q = commonEnd(seriesA, seriesB);
    if (q < 0) return null;
    const read = (series: FeedSeries | null, field: "mid" | "spread" | "depth1" | "depth5"): number => {
      if (!series) return Number.NaN;
      const s = series.slot(q);
      return s >= 0 ? series[field][s] : Number.NaN;
    };
    const tick = storeA.feed.tick_size;
    const lot = storeA.feed.lot_size;
    const cell = (field: "mid" | "spread" | "depth1" | "depth5", scale: number, decimals: number): Kpi => {
      const a = read(seriesA, field) * scale;
      const b = read(seriesB, field) * scale;
      return { a: fmt.fixed(a, decimals), b: seriesB ? fmt.fixed(b, decimals) : "–", d: seriesB ? fmt.signed(a - b, decimals) : "" };
    };
    return [cell("mid", tick, 2), cell("spread", 1, 0), cell("depth1", lot, 1), cell("depth5", lot, 1)];
  }, 500);
  const scale = usePolled(() => {
    const s = renderer?.scale;
    return s && Number.isFinite(s.lo) ? `${fmt.compact(s.lo * (storeA?.feed.lot_size ?? 1), 2)}|${fmt.compact(s.hi * (storeA?.feed.lot_size ?? 1), 2)}|${s.bucketTicks}` : "";
  }, 1000);

  const base = storeA?.feed.base ?? t("unit.base");
  const quote = storeA?.feed.quote ?? t("unit.quote");
  const names = [t("lab.ab.kpi.mid", { unit: quote }), t("lab.ab.kpi.spread"), t("lab.ab.kpi.depth1", { unit: base }), t("lab.ab.kpi.depth5", { unit: base })];
  const overrides = appliedOverrides(hello);
  const aLabel = Object.keys(overrides).length > 0 ? t("lab.ab.a.changed", { summary: overridesSummary(t, fmt, overrides) }) : t("lab.ab.a.base", { model });
  const bLabel = Object.keys(overrides).length > 0 ? t("lab.ab.b.changed") : t("lab.ab.b.base", { model });
  // After a `respec` the stream has A only from its `since_q` (protocol §3.1): its pane is empty before.
  const sinceA = hello?.session.feeds.find((feed) => feed.feed === 0)?.since_q;
  const aSince = typeof sinceA === "number" && sinceA > 0 && storeA ? t("lab.ab.a.since", { t: fmt.clock(sinceA * storeA.quantumNs, 0) }) : "";
  const aText = aSince ? `${aLabel} · ${aSince}` : aLabel;
  const [lo, hi, bucket] = scale ? scale.split("|") : ["", "", "1"];
  const bucketSize = fmt.compact(Number(bucket) * (storeA?.feed.tick_size ?? 0.01), 3);

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      subtitle={t("lab.ab.subtitle")}
      legend={
        <Legend
          edge="header"
          items={[
            { shape: "line", colour: "ink", label: t("lab.ab.legend.mid") },
            { shape: "line", colour: "dotted", label: t("lab.ab.legend.perp") },
            { shape: "dot", colour: "fam-own", label: t("lab.ab.legend.desk") },
          ]}
        />
      }
      toolbar={
        <Select<number>
          label={t("lab.ab.window")}
          prefix={t("lab.ab.window")}
          value={windowS}
          options={AB_WINDOWS_S.map((seconds) => ({ value: seconds, label: t("time.minutes", { n: seconds / 60 }) }))}
          onChange={setWindowS}
          testId="ab-window"
        />
      }
      status={
        <>
          <span data-collapse="2">{t("lab.ab.foot", { size: bucketSize, quote })}</span>
          <span className="ml-legend__item">
            <span className="ml-muted">{t("lab.ab.bid")}</span>
            <span className="ml-legend__swatch ml-legend__swatch--ramp ml-legend__swatch--heat-bid" />
          </span>
          <span className="ml-legend__item">
            <span className="ml-muted">{t("lab.ab.ask")}</span>
            <span className="ml-legend__swatch ml-legend__swatch--ramp ml-legend__swatch--heat-ask" />
          </span>
          {lo && <span className="ml-muted">{t("lab.ab.scale", { lo, hi, unit: base })}</span>}
        </>
      }
    >
      <div className="ml-lab-ab" data-testid="lab-ab">
        <div className="ml-lab-kpis">
          {names.map((name, i) => (
            <div key={name} className="ml-lab-kpi" data-testid={`ab-kpi-${i}`}>
              <span className="ml-lab-kpi__name">{name}</span>
              <span className="ml-lab-tag">A</span>
              <span className="ml-lab-strong">{kpis?.[i].a ?? "–"}</span>
              <span className="ml-lab-kpi__d">{kpis?.[i].d ?? ""}</span>
              <span className="ml-lab-tag ml-lab-tag--b">B</span>
              <span className="ml-lab-kpi__b">{kpis?.[i].b ?? "–"}</span>
              <span className="ml-lab-kpi__dl">{t("lab.ab.diff")}</span>
            </div>
          ))}
        </div>
        <div className="ml-lab-ab__labels">
          <span className="ml-lab-ab__label">
            <span className="ml-lab-tag ml-lab-tag--strong">A</span>
            <span className="ml-lab-ab__label-text" title={aText}>
              {aText}
            </span>
          </span>
          <span className="ml-lab-ab__label">
            <span className="ml-lab-tag">B</span>
            <span className="ml-lab-ab__label-text">{twin ? bLabel : t("lab.ab.noTwin")}</span>
          </span>
          <span className="ml-lab-ab__label-axis" />
        </div>
        <div className="ml-lab-ab__plot" ref={containerRef} data-testid="ab-plot">
          {!twin && (
            <div className="ml-lab-ab__notwin" data-testid="ab-notwin">
              <p className="ml-lab-ab__notwin-title">{t("lab.ab.noTwin")}</p>
              <p className="ml-lab-note">{t("lab.ab.noTwinText")}</p>
              <Button label={t("lab.ab.fork")} variant="primary" size="bar" disabled={!interactive || forkOutcome.state === "sending"} onClick={() => void useLab.getState().setFork(true)} testId="ab-fork">
                {forkOutcome.state === "sending" ? t("lab.ab.forking") : t("lab.ab.fork")}
              </Button>
              {forkOutcome.state === "refused" && (
                <p className="ml-lab-note ml-lab-note--alert" role="alert">
                  {t("lab.ab.forkRefused", { reason: refusal(forkOutcome.refusal) })}
                </p>
              )}
              {forkOutcome.state === "unanswered" && <p className="ml-lab-note">{noAnswerText(forkOutcome.why, t)}</p>}
              {!interactive && <p className="ml-lab-note">{t("lab.needsLive")}</p>}
            </div>
          )}
        </div>
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "ab-compare",
  title: "lab.ab.title",
  Component: AbPanel,
};

export default plugin;

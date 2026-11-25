// «Línea de tiempo»: the session as stacked lanes on one time axis. On the left, each lane with its name and
// its value now; in the middle, the lanes; on the right, their scales. The lanes that do not fit the height
// are left out from the bottom (never squeezed), and the head of the column says how many.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useAlertRules } from "../../alerts/store";
import { useI18n, type MessageKey, type Translate } from "../../i18n";
import type { LiveStudies } from "../../studies/live";
import { STUDIES } from "../../studies/registry";
import type { StudyRun } from "../../studies/run";
import { SEVERITY_KEYS, valueText } from "../../studies/ui/format";
import { startFollowing, useLiveStudies, useRun, useTick } from "../../studies/ui/hooks";
import { StatusIcon } from "../../studies/ui/icons";
import { Popover } from "radix-ui";
import { HelpButton, PlusIcon, readTheme, type Theme } from "../../ui";
import { useMarks } from "../../core/marks";
import { useFeedStore } from "../shared/context";
import { quantumOf, tradesEndAt, useInstant } from "../shared/instant";
import { PanelFrame, SourceBadge, usePanelHelpContent } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { flowBucketSeconds, TimelineRenderer, type LaneBox, type LaneKind } from "./renderer";
import { useTimelineView } from "./view";
import "./timeline.css";

/** The study lanes, in order. */
const STUDY_LANES = ["vpin", "book-imbalance", "resilience", "order-trade-ratio"] as const;

interface LaneDef {
  id: string;
  kind: LaneKind;
  /** Panel whose help the lane's «?» opens. */
  help: string;
  study?: string;
}

function laneDefs(reference: boolean): LaneDef[] {
  return [
    { id: "book", kind: "book", help: "heatmap" },
    { id: "price", kind: "price", help: "price" },
    ...(reference ? [{ id: "perp-spot", kind: "perp-spot" as const, help: "perp-spot" }] : []),
    { id: "spread", kind: "spread", help: "spread" },
    { id: "flow", kind: "flow", help: "flow-by-agent" },
    ...STUDY_LANES.map((study) => ({ id: `study-${study}`, kind: "study" as const, help: `study-${study}`, study })),
    { id: "events", kind: "events", help: "alerts" },
  ];
}

/** Order in which lanes give way when the height is short: the studies from the bottom, then flow, then perp. */
const DROP_ORDER = ["study-order-trade-ratio", "study-resilience", "study-book-imbalance", "study-vpin", "flow", "perp-spot", "spread"];

interface Placed {
  def: LaneDef;
  top: number;
  height: number;
}

/** Heights of the lanes for a plot area `available` pixels tall. */
function placeLanes(defs: LaneDef[], available: number, theme: Theme): { lanes: Placed[]; hidden: number; roomy: boolean } {
  const fixedHeight = (def: LaneDef, roomy: boolean): number => {
    if (def.kind === "flow") return roomy ? theme.laneFlowHeight : theme.laneFlowHeightCompact;
    if (def.kind === "events") return roomy ? theme.laneEventsHeight : theme.laneEventsHeightCompact;
    return roomy ? theme.laneHeight : theme.laneHeightCompact;
  };
  const minFlex = theme.laneBookMin + theme.lanePriceMin;
  let shown = defs;
  let roomy = true;
  const fits = (list: LaneDef[], r: boolean): boolean =>
    available - list.filter((def) => def.kind !== "book" && def.kind !== "price").reduce((sum, def) => sum + fixedHeight(def, r), 0) >= minFlex;
  if (!fits(shown, true)) {
    roomy = false;
    for (const id of DROP_ORDER) {
      if (fits(shown, false)) break;
      shown = shown.filter((def) => def.id !== id);
    }
  }
  const fixed = shown.filter((def) => def.kind !== "book" && def.kind !== "price").reduce((sum, def) => sum + fixedHeight(def, roomy), 0);
  const rest = Math.max(minFlex, available - fixed);
  const book = Math.round((rest * 3.3) / 4.65);
  let top = 0;
  const lanes = shown.map((def) => {
    const height = def.kind === "book" ? book : def.kind === "price" ? rest - book : fixedHeight(def, roomy);
    const placed = { def, top, height };
    top += height;
    return placed;
  });
  return { lanes, hidden: defs.length - shown.length, roomy };
}

function LaneHelp({ panelId, name }: { panelId: string; name: string }): ReactElement {
  const t = useI18n((state) => state.t);
  const content = usePanelHelpContent(panelId, name);
  const [open, setOpen] = useState(false);
  return <HelpButton label={t("panel.timeline.laneHelp", { lane: name })} content={content} open={open} onOpenChange={setOpen} />;
}

/** A study run held for the life of the panel, handed to the parent once it exists. */
function useStudyRuns(live: LiveStudies | null): Map<string, StudyRun> {
  const a = useRun(live, STUDY_LANES[0], undefined);
  const b = useRun(live, STUDY_LANES[1], undefined);
  const c = useRun(live, STUDY_LANES[2], undefined);
  const d = useRun(live, STUDY_LANES[3], undefined);
  return useMemo(() => {
    const runs = new Map<string, StudyRun>();
    [a, b, c, d].forEach((run, i) => {
      if (run) runs.set(STUDY_LANES[i], run);
    });
    return runs;
  }, [a, b, c, d]);
}

/** The «+» of the lanes column: which lanes to show (the book always stays). */
function LaneChooser({ defs }: { defs: LaneDef[] }): ReactElement {
  const { t } = useI18n();
  const hiddenLanes = useTimelineView((state) => state.hiddenLanes);
  const toggleLane = useTimelineView((state) => state.toggleLane);
  const label = t("panel.timeline.chooseLanes");
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="ml-icon-btn" aria-label={label} title={label} data-testid="lanes-add">
          <PlusIcon />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-popover ml-lane-chooser" side="bottom" align="start" sideOffset={readTheme().space2} data-testid="lanes-chooser">
          <p className="ml-popover__title">{label}</p>
          {defs
            .filter((def) => def.kind !== "book")
            .map((def) => (
              <label className="ml-check ml-lane-chooser__choice" key={def.id}>
                <input type="checkbox" checked={!hiddenLanes.includes(def.id)} onChange={() => toggleLane(def.id)} />
                <span>{laneName(t, def)}</span>
              </label>
            ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function laneName(t: Translate, def: LaneDef): string {
  switch (def.kind) {
    case "book":
      return t("panel.timeline.lane.book");
    case "price":
      return t("panel.timeline.lane.price");
    case "perp-spot":
      return t("panel.timeline.lane.perpSpot");
    case "spread":
      return t("panel.timeline.lane.spread");
    case "flow":
      return t("panel.timeline.lane.flow");
    case "events":
      return t("panel.timeline.lane.events");
    case "study": {
      const study = STUDIES.get(def.study ?? "");
      return study ? t(study.short) : def.id;
    }
  }
}

function TimelinePanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const live = useLiveStudies();
  useEffect(() => startFollowing(), []);
  useTick(250);
  const runs = useStudyRuns(live);
  const rules = useAlertRules((state) => state.rules);
  const marks = useMarks((state) => state.marks);
  const windowS = useTimelineView((state) => state.windowS);
  const headNs = useTimelineView((state) => state.headNs);
  const [height, setHeight] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const theme = useMemo(() => readTheme(), []);
  const { containerRef, renderer } = useRenderer((container) => new TimelineRenderer(container, store, t, fmt), [store]);
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const observer = new ResizeObserver(() => setHeight(root.clientHeight));
    observer.observe(root);
    setHeight(root.clientHeight);
    return () => observer.disconnect();
  }, []);

  const reference = store.feed.caps?.reference !== false;
  const allDefs = useMemo(() => laneDefs(reference), [reference]);
  const hiddenLanes = useTimelineView((state) => state.hiddenLanes);
  const defs = useMemo(() => allDefs.filter((def) => !hiddenLanes.includes(def.id)), [allDefs, hiddenLanes]);
  const layout = useMemo(() => placeLanes(defs, Math.max(0, height - theme.laneAxisHeight), theme), [defs, height, theme]);

  useEffect(() => {
    if (!renderer) return;
    const boxes: LaneBox[] = layout.lanes.map(({ def, top, height: h }) => {
      const box: LaneBox = { id: def.id, kind: def.kind, top, height: h, name: laneName(t, def) };
      if (def.kind === "study" && def.study) {
        const run = runs.get(def.study) ?? null;
        const studyDef = STUDIES.get(def.study);
        box.run = run;
        box.output = run ? run.primaryIndex() : 0;
        if (studyDef && run) {
          const output = studyDef.outputs[box.output];
          box.format = (value) => valueText(fmt, output, value);
        }
      }
      return box;
    });
    renderer.setLanes(boxes, theme.laneAxisHeight);
  }, [renderer, layout, runs, t, fmt, theme]);

  // The values of the lanes now, or at the fixed instant.
  const instant = useInstant((state) => state.tNs);
  const touch = store.touch;
  const tick = store.feed.tick_size;
  const decimals = Math.max(0, Math.round(-Math.log10(tick)));
  const trades = store.trades;
  const instantIndex = instant === null ? touch.t.total - 1 : quantumOf(store, instant) - store.baseQ;
  const indexHeld = instantIndex >= touch.t.first && instantIndex < touch.t.total;
  const tradesEnd = instant === null ? trades.count : tradesEndAt(store, instant);
  const lastTrade = tradesEnd > trades.first ? trades.p[(tradesEnd - 1) & trades.mask] : Number.NaN;
  const quote = t("unit.quote");
  const priceNow = Number.isFinite(lastTrade) ? fmt.fixed(store.priceOf(lastTrade), decimals) : "–";
  const mid = indexHeld ? touch.mid.at(instantIndex) : Number.NaN;
  const ref = indexHeld ? touch.ref.at(instantIndex) : Number.NaN;
  const basis = Number.isFinite(ref) && Number.isFinite(mid) ? ((ref - mid) / (store.feed.price_base + mid)) * 1e4 : Number.NaN;
  const spread = indexHeld ? touch.spread.at(instantIndex) : Number.NaN;
  const depthBucket = store.depth ? store.depth.lods[0] * tick : tick;
  const events = marks.filter((mark) => (mark.kind === "injection" || mark.kind === "alert") && (mark.feed === undefined || mark.feed === store.feed.feed)).length;

  const label = (def: LaneDef): ReactNode => {
    const name = laneName(t, def);
    const help = <LaneHelp panelId={def.help} name={name} />;
    switch (def.kind) {
      case "book":
        return (
          <>
            <span className="ml-lane__head">
              <span className="ml-lane__name">{name}</span>
              <SourceBadge />
              <span className="ml-panel__spacer" />
              {help}
            </span>
            <span className="ml-lane__big">
              {priceNow} <span className="ml-muted ml-lane__unit">{quote}</span>
            </span>
            <span className="ml-muted" data-lane-detail="1" data-multiline="">
              {t("panel.timeline.book.note", { unit: t("unit.base"), size: fmt.fixed(depthBucket, decimals), quote })}
            </span>
            <span className="ml-lane__legend" data-lane-detail="2">
              <span className="ml-lane__key">
                <span className="ml-lane__swatch ml-lane__swatch--line" />
                {t("panel.heatmap.legend.mid")}
              </span>
              {reference && (
                <span className="ml-lane__key">
                  <span className="ml-lane__swatch ml-lane__swatch--dotted" />
                  {t("panel.heatmap.legend.ref")}
                </span>
              )}
              <span className="ml-lane__key">
                <span className="ml-lane__swatch ml-lane__swatch--dot ml-lane__swatch--bid" />
                {t("panel.heatmap.legend.buys")}
              </span>
              <span className="ml-lane__key">
                <span className="ml-lane__swatch ml-lane__swatch--dot ml-lane__swatch--ask" />
                {t("panel.timeline.book.sells")}
              </span>
            </span>
          </>
        );
      case "price":
        return (
          <>
            <span className="ml-lane__head">
              <span className="ml-lane__name">{name}</span>
              <span className="ml-muted">{t("panel.timeline.price.candles", { interval: t("time.seconds", { n: windowS <= 90 ? 1 : windowS <= 900 ? 5 : 60 }) })}</span>
              <span className="ml-panel__spacer" />
              {help}
            </span>
            <span className="ml-lane__value ml-lane__value--left">
              {priceNow} <span className="ml-muted ml-lane__unit">{quote}</span>
            </span>
            <span className="ml-lane__legend ml-lane__legend--row" data-lane-detail="1">
              <span className="ml-lane__key">
                <span className="ml-lane__swatch ml-lane__swatch--square ml-lane__swatch--bid" />
                {t("panel.timeline.price.up")}
              </span>
              <span className="ml-lane__key">
                <span className="ml-lane__swatch ml-lane__swatch--square ml-lane__swatch--ask" />
                {t("panel.timeline.price.down")}
              </span>
            </span>
          </>
        );
      case "perp-spot":
      case "spread":
        return (
          <span className="ml-lane__pair">
            <span className="ml-lane__name">{name}</span>
            <span className="ml-lane__value">
              {def.kind === "spread"
                ? Number.isFinite(spread)
                  ? t(spread === 1 ? "panel.ladder.tick" : "panel.ladder.ticks", { n: fmt.integer(spread) })
                  : "–"
                : Number.isFinite(basis)
                  ? fmt.signed(basis, 2)
                  : "–"}
            </span>
            <span className="ml-muted ml-lane__small">
              {def.kind === "spread" ? t("panel.timeline.spread.note", { tick: fmt.fixed(tick, decimals), quote }) : t("panel.timeline.perp.note", { bp: t("unit.bp") })}
            </span>
            {help}
          </span>
        );
      case "flow":
        return (
          <>
            <span className="ml-lane__head">
              <span className="ml-lane__name">{name}</span>
              <span className="ml-panel__spacer" />
              {help}
            </span>
            {layout.roomy && <span className="ml-muted ml-lane__small">{t("panel.timeline.flow.note", { unit: t("unit.base"), s: fmt.integer(flowBucketSeconds(windowS)) })}</span>}
            <span className="ml-lane__families">
              {(["background", "makers", "noise", "perp"] as const).map((family, i) => (
                <span className="ml-lane__key" key={family}>
                  <span className={`ml-lane__swatch ml-lane__swatch--square ml-lane__swatch--fam${i + 1}`} />
                  {t(`family.${family}` as MessageKey)}
                </span>
              ))}
            </span>
          </>
        );
      case "study": {
        const run = runs.get(def.study ?? "");
        const studyDef = STUDIES.get(def.study ?? "");
        let value = "–";
        let status: { kind: string; icon: ReactNode; label: string } | null = null;
        let firing = false;
        if (run && studyDef && instant !== null) {
          // At the fixed instant: the value the history of the run holds for it; the alert state is that of now.
          const i = run.primaryIndex();
          const ring = run.series[i];
          const at = run.t.total - 1 - (run.lastQ - quantumOf(store, instant));
          const v = at >= ring.first && at < ring.total ? ring.at(at) : Number.NaN;
          if (Number.isFinite(v)) value = valueText(fmt, studyDef.outputs[i], v);
        } else if (run && studyDef) {
          const i = run.primaryIndex();
          const v = run.value(i);
          if (run.defined(i) && Number.isFinite(v)) value = valueText(fmt, studyDef.outputs[i], v);
          const alert = live?.alerts.studyAlert(studyDef.id);
          if (alert) {
            firing = alert.state === "firing";
            status = {
              kind: alert.severity,
              icon: <StatusIcon kind={alert.state === "pending" ? "pending" : alert.severity} />,
              label: alert.state === "pending" ? t("alert.state.pending") : t(SEVERITY_KEYS[alert.severity]),
            };
          } else if (run.state(i).state === "warming") {
            status = { kind: "good", icon: <StatusIcon kind="pending" />, label: t("study.state.warming", { pct: fmt.fixed(run.progress[i] * 100, 0) }) };
          } else if (rules.some((rule) => rule.enabled && rule.conditions.some((condition) => condition.study === studyDef.id))) {
            status = { kind: "good", icon: <StatusIcon kind="good" />, label: t("alert.state.calm") };
          } else {
            status = { kind: "good", icon: <StatusIcon kind="none" />, label: t("alert.state.noRules") };
          }
        }
        return (
          <span className={`ml-lane__pair${firing ? " ml-lane__pair--firing" : ""}`}>
            <span className="ml-lane__name">{name}</span>
            <span className="ml-lane__value">{value}</span>
            {status && (
              <span className={`ml-lane__status ml-tile__status ml-tile__status--${status.kind}`} title={status.label}>
                {status.icon}
                <span className="ml-lane__status-text">{status.label}</span>
              </span>
            )}
            {help}
          </span>
        );
      }
      case "events":
        return (
          <span className="ml-lane__events">
            <span className="ml-lane__head">
              <span className="ml-lane__name">{name}</span>
              <span className="ml-lane__value ml-lane__value--small">{fmt.integer(events)}</span>
            </span>
            {layout.roomy && <span className="ml-muted ml-lane__small">{t("panel.timeline.events.note")}</span>}
          </span>
        );
    }
  };

  return (
    <PanelFrame panelId={plugin.id} title={plugin.title} bare>
      <div className="ml-timeline" ref={rootRef} data-live={headNs === null ? "" : undefined}>
        <div className="ml-timeline__labels">
          <div className="ml-timeline__labels-head">
            <span className="ml-timeline__caps">{t("panel.timeline.lanes")}</span>
            <span className="ml-muted" data-testid="lanes-value-head">
              {layout.hidden > 0
                ? t("panel.timeline.hidden", { n: fmt.integer(layout.hidden) })
                : instant !== null
                  ? // The column is narrow: the hour is left out while it is zero, as on the tape.
                    t("instant.lanes.at", { clock: fmt.clock(instant, 1).replace(/^00:/, "") })
                  : t("panel.timeline.valueNow")}
            </span>
            <span className="ml-panel__spacer" />
            <LaneChooser defs={allDefs} />
          </div>
          {layout.lanes.map(({ def, top, height: h }) => (
            <div
              key={def.id}
              className={`ml-lane ml-lane--${def.kind}${layout.roomy ? "" : " ml-lane--compact"}`}
              style={{ top: theme.laneAxisHeight + top, height: h }}
              data-testid={`lane-${def.id}`}
            >
              {label(def)}
            </div>
          ))}
        </div>
        <div className="ml-timeline__plots" ref={containerRef} />
        {renderer && !renderer.available && <p className="ml-panel__message">{t("app.webglUnavailable")}</p>}
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "timeline",
  title: "panel.timeline.title",
  Component: TimelinePanel,
};

export default plugin;

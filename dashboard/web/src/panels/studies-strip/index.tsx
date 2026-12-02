// The studies at a glance: one tile per chosen study (name, value with unit, change over 60 s, sparkline, alert
// state, warm-up progress) and a «+» to add or remove studies and choose their preset. A click on a tile opens
// the panel of the study.
//
// Two arrangements, chosen by the room the panel has: a row of tiles when it is a thin strip (dense layout: a
// label cell, the tiles that fit, the keys), a list of rows otherwise (book-focused layout, a window). In the row,
// tiles that do not fit whole are left out, never squeezed, and the label cell says how many.

import { Popover } from "radix-ui";
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { useUi } from "../../app/uiState";
import { useAlertRules } from "../../alerts/store";
import { useI18n, type MessageKey } from "../../i18n";
import type { LiveStudies } from "../../studies/live";
import { STUDIES } from "../../studies/registry";
import { deltaText, SEVERITY_KEYS, unitLabel, valueText } from "../../studies/ui/format";
import { startFollowing, useLiveStudies, useRun, useTick } from "../../studies/ui/hooks";
import { StatusIcon } from "../../studies/ui/icons";
import { Sparkline } from "../../studies/ui/Sparkline";
import "../../studies/ui/studies.css";
import { HelpButton, PlusIcon, readTheme, Select, Tile, type TileProps } from "../../ui";
import { useFeedStore } from "../shared/context";
import { quantumOf, useInstant } from "../shared/instant";
import { PanelFrame, usePanelHelpContent, useHelpToggle } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import { useStrip, type StripTile } from "./config";

/** Points of the sparkline: one per second over the last minute. */
const SPARK_POINTS = 60;

/** What each study answers, in a few words (list arrangement). */
const QUESTIONS: Record<string, MessageKey> = {
  vpin: "strip.question.vpin",
  "book-imbalance": "strip.question.bookImbalance",
  resilience: "strip.question.resilience",
  "order-trade-ratio": "strip.question.orderTradeRatio",
  ti: "strip.question.ti",
  ofi: "strip.question.ofi",
  volatility: "strip.question.volatility",
  depth: "strip.question.depth",
  "mid-v": "strip.question.midV",
};

type Arrangement = "row" | "list";

function StudyTile({ live, tile, layout }: { live: LiveStudies; tile: StripTile; layout: Arrangement }): ReactElement | null {
  const { t, fmt } = useI18n();
  useTick(250);
  const rules = useAlertRules((state) => state.rules);
  const run = useRun(live, tile.study, tile.preset);
  const store = useFeedStore();
  const instant = useInstant((state) => state.tNs);
  const def = STUDIES.get(tile.study);
  if (!def || !run) return null;
  const i = run.primaryIndex();
  const output = def.outputs[i];
  const state = run.state(i);
  const preset = def.presets.find((candidate) => candidate.id === tile.preset);
  const isDefault = preset?.id === def.presets[0]?.id;
  // The default preset adds only its tag (the window of TI, «TI 5 s»); another preset is named after the study.
  const base = layout === "list" ? t(def.title) : t(def.short);
  const label = preset?.tag && isDefault ? `${t(def.short)} ${t(preset.tag)}` : base;
  const props: TileProps = {
    label,
    tag: preset && !isDefault ? t(preset.label) : undefined,
    question: layout === "list" && QUESTIONS[def.id] ? t(QUESTIONS[def.id]) : undefined,
    unit: unitLabel(t, output.unit),
    layout,
    title: t(def.title),
    onSelect: () => useUi.getState().showPanel(`study-${def.id}`),
    testId: `tile-${def.id}`,
  };
  if (state.state === "unavailable") {
    props.status = { kind: "good", icon: <StatusIcon kind="none" />, label: t("study.tile.unavailable") };
  } else if (instant !== null) {
    // At the fixed instant: the value, the change over the minute before it and the minute that ends at it, as
    // the history of the run holds them; the alert state is that of now, so the tile names the instant instead.
    const ring = run.series[i];
    const at = run.t.total - 1 - (run.lastQ - quantumOf(store, instant));
    const clock = fmt.clock(instant, 1);
    if (at >= ring.first && at < ring.total) {
      const value = ring.at(at);
      if (Number.isFinite(value)) props.value = valueText(fmt, output, value);
      const back = at - Math.round(60e9 / run.source.quantumNs);
      props.delta = { text: deltaText(fmt, output, back >= ring.first ? value - ring.at(back) : Number.NaN), reference: t("study.tile.delta60") };
      const step = Math.max(1, Math.round(1e9 / run.source.quantumNs));
      const tail = ring.range(at + 1 - SPARK_POINTS * step, at + 1);
      const points = new Float64Array(Math.ceil(tail.length / step));
      for (let k = 0; k < points.length; k++) points[k] = tail[Math.min(tail.length - 1, k * step + step - 1)];
      props.trend = <Sparkline values={points} range={output.range} />;
      props.status = { kind: "good", icon: <StatusIcon kind="none" />, label: t("instant.strip.status", { clock }) };
    } else {
      props.status = { kind: "good", icon: <StatusIcon kind="none" />, label: t("instant.outsideShort") };
    }
  } else {
    if (state.state === "warming") props.progress = { fraction: state.progress, label: t("study.state.warming", { pct: fmt.fixed(state.progress * 100, 0) }) };
    const value = run.value(i);
    if (Number.isFinite(value)) props.value = valueText(fmt, output, value);
    props.delta = { text: deltaText(fmt, output, run.delta(i, 60)), reference: t("study.tile.delta60") };
    const ring = run.series[i];
    const step = Math.max(1, Math.round(1e9 / run.source.quantumNs));
    const tail = ring.tail(SPARK_POINTS * step);
    const points = new Float64Array(Math.ceil(tail.length / step));
    for (let k = 0; k < points.length; k++) points[k] = tail[Math.min(tail.length - 1, k * step + step - 1)];
    props.trend = <Sparkline values={points} range={output.range} />;
  }
  if (state.state !== "unavailable" && instant === null) {
    const alert = live.alerts.studyAlert(def.id);
    if (alert) {
      props.firing = alert.state === "firing";
      props.status = {
        kind: alert.severity,
        icon: <StatusIcon kind={alert.state === "pending" ? "pending" : alert.severity} />,
        label: alert.state === "pending" ? t("alert.state.pending") : t(SEVERITY_KEYS[alert.severity]),
      };
    } else if (rules.some((rule) => rule.enabled && rule.conditions.some((condition) => condition.study === def.id))) {
      props.status = { kind: "good", icon: <StatusIcon kind="good" />, label: t("alert.state.calm") };
    } else {
      // Every tile has the same anatomy: without an active rule the state line says so, with a neutral icon.
      props.status = { kind: "good", icon: <StatusIcon kind="none" />, label: t("alert.state.noRules") };
    }
  }
  return <Tile {...props} />;
}

function Chooser({ hidden }: { hidden: number }): ReactElement {
  const { t, fmt } = useI18n();
  const tiles = useStrip((state) => state.tiles);
  const toggle = useStrip((state) => state.toggle);
  const setPreset = useStrip((state) => state.setPreset);
  const label = hidden > 0 ? `${t("study.strip.add")} · ${t("strip.hidden", { n: fmt.integer(hidden) })}` : t("study.strip.add");
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="ml-icon-btn" aria-label={label} title={label} data-testid="strip-add">
          <PlusIcon />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-popover ml-strip__chooser" side="bottom" align="end" sideOffset={readTheme().space2}>
          <p className="ml-popover__title">{t("study.strip.choose")}</p>
          {[...STUDIES.values()].map((def) => {
            const chosen = tiles.find((tile) => tile.study === def.id);
            return (
              <div className="ml-strip__choice" key={def.id}>
                <label className="ml-check">
                  <input type="checkbox" checked={chosen !== undefined} onChange={() => toggle(def.id)} />
                  <span>{t(def.title)}</span>
                </label>
                {chosen && def.presets.length > 1 && (
                  <Select<string>
                    label={t("study.panel.preset")}
                    value={chosen.preset}
                    options={def.presets.map((option) => ({ value: option.id, label: t(option.label) }))}
                    onChange={(preset) => setPreset(def.id, preset)}
                  />
                )}
              </div>
            );
          })}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Leaves out, from the end, the tiles of the row whose content does not fit whole. Returns how many it left out. */
function fitRow(row: HTMLElement): number {
  const tiles = [...row.querySelectorAll<HTMLElement>(":scope > .ml-tile")];
  for (const tile of tiles) tile.hidden = false;
  let shown = tiles.length;
  const overflows = (): boolean => tiles.slice(0, shown).some((tile) => tile.scrollWidth > tile.clientWidth + 0.5);
  while (shown > 1 && overflows()) {
    shown--;
    tiles[shown].hidden = true;
  }
  return tiles.length - shown;
}

function StudiesStrip(): ReactElement {
  const { t, fmt } = useI18n();
  const live = useLiveStudies();
  const tiles = useStrip((state) => state.tiles);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState<Arrangement>("row");
  const [hidden, setHidden] = useState(0);
  const name = t(plugin.title);
  const help = usePanelHelpContent(plugin.id, name);
  const [helpOpen, setHelpOpen] = useHelpToggle(plugin.id);
  const instant = useInstant((state) => state.tNs);

  // The arrangement follows the height the panel is given.
  useEffect(() => {
    const body = bodyRef.current?.closest(".ml-panel")?.parentElement;
    if (!body) return;
    const observer = new ResizeObserver(() => setLayout(body.clientHeight < 3 * readTheme().tileRowHeight ? "row" : "list"));
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  // In the row, the tiles that fit; checked again when the room changes and once a second as values change.
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (layout !== "row" || !row) return;
    const fit = (): void => setHidden(fitRow(row));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    const timer = window.setInterval(fit, 1000);
    return () => {
      observer.disconnect();
      window.clearInterval(timer);
    };
  }, [layout, tiles, live]);

  const items = live ? tiles.map((tile) => <StudyTile key={`${tile.study}:${tile.preset}`} live={live} tile={tile} layout={layout} />) : null;
  if (layout === "row") {
    return (
      <PanelFrame panelId={plugin.id} title={plugin.title} bodyRef={bodyRef} bare>
        <div className="ml-strip" ref={rowRef} data-testid="strip-row">
          <div className="ml-strip__label">
            <span className="ml-strip__name">{name}</span>
            <span className="ml-strip__note" data-testid="strip-note">
              {hidden > 0 ? t("strip.hidden", { n: fmt.integer(hidden) }) : instant !== null ? t("instant.strip.at", { clock: fmt.clock(instant, 1) }) : t("strip.window")}
            </span>
          </div>
          {items}
          <div className="ml-strip__end">
            <Chooser hidden={hidden} />
            <HelpButton label={t("panel.helpOf", { panel: name })} content={help} open={helpOpen} onOpenChange={setHelpOpen} />
          </div>
        </div>
      </PanelFrame>
    );
  }
  return (
    <PanelFrame panelId={plugin.id} title={plugin.title} subtitle={t("strip.window")} bodyRef={bodyRef} toolbar={<Chooser hidden={0} />} instant>
      <div className="ml-strip-list" data-testid="strip-list">
        {items}
      </div>
    </PanelFrame>
  );
}

startFollowing();

const plugin: PanelPlugin = {
  id: "studies-strip",
  title: "study.strip.title",
  Component: StudiesStrip,
};

export default plugin;

// The strip of study tiles: one tile per chosen study (label, value with unit, change over 60 s, sparkline,
// alert state, warm-up progress) and a "+" to add or remove studies and choose their preset.

import { Popover } from "radix-ui";
import { useRef, type ReactElement } from "react";
import { useAlertRules } from "../../alerts/store";
import { useI18n } from "../../i18n";
import type { LiveStudies } from "../../studies/live";
import { STUDIES } from "../../studies/registry";
import { deltaText, SEVERITY_KEYS, unitLabel, valueText } from "../../studies/ui/format";
import { startFollowing, useLiveStudies, useRun, useTick } from "../../studies/ui/hooks";
import { StatusIcon } from "../../studies/ui/icons";
import { Sparkline } from "../../studies/ui/Sparkline";
import "../../studies/ui/studies.css";
import { PlusIcon, readTheme, Select, Tile, type TileProps } from "../../ui";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import { useStrip, type StripTile } from "./config";

/** Points of the sparkline: one per second over the last minute. */
const SPARK_POINTS = 60;

function StudyTile({ live, tile }: { live: LiveStudies; tile: StripTile }): ReactElement | null {
  const { t, fmt } = useI18n();
  useTick(250);
  const rules = useAlertRules((state) => state.rules);
  const run = useRun(live, tile.study, tile.preset);
  const def = STUDIES.get(tile.study);
  if (!def || !run) return null;
  const i = run.primaryIndex();
  const output = def.outputs[i];
  const state = run.state(i);
  const preset = def.presets.find((candidate) => candidate.id === tile.preset);
  // The default preset adds only its tag (the window of TI, «TI 5 s»); another preset is named after the study.
  const label = !preset
    ? t(def.short)
    : preset.id !== def.presets[0]?.id
      ? `${t(def.short)} · ${t(preset.label)}`
      : preset.tag
        ? `${t(def.short)} ${t(preset.tag)}`
        : t(def.short);

  const props: TileProps = { label, unit: unitLabel(t, output.unit), testId: `tile-${def.id}` };
  if (state.state === "unavailable") {
    props.delta = { text: t("study.tile.unavailable"), reference: "" };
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
  const alert = live.alerts.studyAlert(def.id);
  if (alert) {
    props.status = {
      kind: alert.severity,
      icon: <StatusIcon kind={alert.state === "pending" ? "pending" : alert.severity} />,
      label: alert.state === "pending" ? t("alert.state.pending") : t(SEVERITY_KEYS[alert.severity]),
    };
  } else if (rules.some((rule) => rule.enabled && rule.conditions.some((condition) => condition.study === def.id))) {
    props.status = { kind: "good", icon: <StatusIcon kind="good" />, label: t("alert.state.calm") };
  } else {
    // Every tile has the same anatomy: without an active rule the state line says so, with a neutral icon
    // (the tile has no neutral kind; the class of the icon sets its colour).
    props.status = { kind: "good", icon: <StatusIcon kind="none" />, label: t("alert.state.noRules") };
  }
  return <Tile {...props} />;
}

function Chooser(): ReactElement {
  const { t } = useI18n();
  const tiles = useStrip((state) => state.tiles);
  const toggle = useStrip((state) => state.toggle);
  const setPreset = useStrip((state) => state.setPreset);
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="ml-btn ml-btn--icon ml-strip__add" aria-label={t("study.strip.add")} title={t("study.strip.add")} data-testid="strip-add">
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

function StudiesStrip(): ReactElement {
  const live = useLiveStudies();
  const tiles = useStrip((state) => state.tiles);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  return (
    <PanelFrame panelId={plugin.id} title={plugin.title} bodyRef={bodyRef} toolbar={<Chooser />}>
      <div className="ml-strip">{live && tiles.map((tile) => <StudyTile key={`${tile.study}:${tile.preset}`} live={live} tile={tile} />)}</div>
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

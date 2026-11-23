import { useEffect, useState, type ReactElement } from "react";
import { useI18n, type Translate } from "../../i18n";
import { Button, Select, TargetIcon } from "../../ui";
import { useFeedStore, usePolled } from "../shared/context";
import { Legend, type LegendItem } from "../shared/Legend";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { HeatmapRenderer } from "./renderer";

export const WINDOWS_S = [30, 60, 120, 180, 300, 600];
const DEFAULT_WINDOW_S = 180;

/** The key of the heat: what a colour means and the two ramps with the ends of the scale (design footer). */
export function HeatScale({ renderer }: { renderer: HeatmapRenderer | null }): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const scale = usePolled(() => {
    const value = renderer?.scale;
    return value ? `${value.lo}|${value.hi}|${value.bucketTicks}` : "";
  }, 1000);
  const [lo, hi, bucket] = scale ? scale.split("|").map(Number) : [Number.NaN, Number.NaN, 1];
  const size = bucket * store.feed.tick_size;
  const decimals = Math.max(0, Math.ceil(-Math.log10(size) - 1e-9));
  return (
    <>
      <span data-collapse="2">{t("panel.heatmap.foot.bucket", { unit: t("unit.base"), size: fmt.fixed(size, decimals), quote: t("unit.quote") })}</span>
      <span className="ml-legend__item">
        <span className="ml-muted">bid</span>
        <span className="ml-legend__swatch ml-legend__swatch--ramp ml-legend__swatch--heat-bid" />
      </span>
      <span className="ml-legend__item">
        <span className="ml-muted">ask</span>
        <span className="ml-legend__swatch ml-legend__swatch--ramp ml-legend__swatch--heat-ask" />
      </span>
      {lo === lo && (
        <span className="ml-muted" data-testid="heat-scale">
          {t("panel.heatmap.scale", { lo: fmt.compact(lo, 2), hi: fmt.compact(hi, 2), unit: t("unit.base") })}
        </span>
      )}
    </>
  );
}

/** Items of the key in the header: the lines and the trades drawn over the heat. */
export function heatLegend(t: Translate, reference: boolean): LegendItem[] {
  return [
    { shape: "line", colour: "ink", label: t("panel.heatmap.legend.mid") },
    ...(reference ? [{ shape: "line" as const, colour: "dotted" as const, label: t("panel.heatmap.legend.ref") }] : []),
    { shape: "dot", colour: "bid-strong", label: t("panel.heatmap.legend.buys") },
    { shape: "dot", colour: "ask-strong", label: t("panel.heatmap.legend.sells", { unit: t("unit.base") }) },
  ];
}

function HeatmapPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [windowS, setWindowS] = useState(DEFAULT_WINDOW_S);
  const [follow, setFollow] = useState(true);
  const { containerRef, renderer } = useRenderer(
    (container) => new HeatmapRenderer(container, store, t, fmt, { onFollowChange: setFollow }),
    [store],
  );
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setWindowSeconds(windowS), [renderer, windowS]);
  useEffect(() => renderer?.setFollow(follow), [renderer, follow]);

  const retainedS = ((store.depth?.capacity ?? 0) * store.quantumNs) / 1e9;
  const windows = WINDOWS_S.filter((seconds) => seconds <= retainedS).map((seconds) => ({
    value: seconds,
    label: seconds < 60 ? t("time.seconds", { n: seconds }) : t("time.minutes", { n: seconds / 60 }),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      legend={<Legend edge="header" items={heatLegend(t, store.feed.caps?.reference !== false)} />}
      toolbar={
        <>
          <Select<number> label={t("panel.heatmap.window")} prefix={t("panel.heatmap.window")} value={windowS} options={windows} onChange={setWindowS} testId="heatmap-window" />
          <Button label={t("panel.heatmap.follow")} icon={<TargetIcon />} pressed={follow} onClick={() => setFollow(!follow)} testId="heatmap-follow" />
        </>
      }
      status={
        <>
          <HeatScale renderer={renderer} />
          <span className="ml-panel__spacer" />
          <span className="ml-muted" data-collapse="3">
            {t("panel.heatmap.foot.hint")}
          </span>
        </>
      }
    >
      {renderer && !renderer.available && <p className="ml-panel__message">{t("app.webglUnavailable")}</p>}
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "heatmap",
  title: "panel.heatmap.title",
  Component: HeatmapPanel,
};

export default plugin;

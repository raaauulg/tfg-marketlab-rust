import { useEffect, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Choice } from "../../ui";
import { useFeedStore } from "../shared/context";
import { Legend } from "../shared/Legend";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { SpreadChartRenderer } from "./renderer";

const WINDOWS_S = [60, 300, 1800];

function SpreadPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [windowS, setWindowS] = useState(60);
  const { containerRef, renderer } = useRenderer(
    (container) => new SpreadChartRenderer(container, store, t, fmt),
    [store],
  );
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setWindowSeconds(windowS), [renderer, windowS]);
  useEffect(() => {
    // Benchmark hook: `?spreadWindow=S` pins the visible span, in seconds.
    const fixed = Number(new URLSearchParams(window.location.search).get("spreadWindow"));
    if (fixed > 0) setWindowS(fixed);
  }, []);

  const options = WINDOWS_S.map((seconds) => ({
    value: seconds,
    label: t("time.minutes", { n: seconds / 60 }),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      subtitle={t("panel.spread.subtitle", { tick: fmt.fixed(store.feed.tick_size, Math.max(0, Math.round(-Math.log10(store.feed.tick_size)))), unit: t("unit.quote") })}
      legend={
        <Legend
          edge="header"
          items={[
            { shape: "line", colour: "ink", label: t("panel.spread.legend.spread") },
            { shape: "line", colour: "muted", label: t("panel.spread.legend.mean") },
          ]}
        />
      }
      toolbar={<Choice<number> label={t("panel.spread.window")} prefix={t("panel.spread.window")} value={windowS} options={options} onChange={setWindowS} testId="spread-window" />}
    />
  );
}

const plugin: PanelPlugin = {
  id: "spread",
  title: "panel.spread.title",
  Component: SpreadPanel,
};

export default plugin;

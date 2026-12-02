import { useEffect, useState, type ReactElement } from "react";
import { CANDLE_INTERVALS_S, type CandleIntervalS } from "../../core/store";
import { useI18n } from "../../i18n";
import { Choice } from "../../ui";
import { useFeedStore } from "../shared/context";
import { Legend } from "../shared/Legend";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { PriceChartRenderer } from "./renderer";

function PricePanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [interval, setIntervalS] = useState<CandleIntervalS>(1);
  const { containerRef, renderer } = useRenderer(
    (container) => new PriceChartRenderer(container, store, t, fmt),
    [store],
  );
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setIntervalSeconds(interval), [renderer, interval]);
  useEffect(() => {
    // Benchmark hook: `?candles=N` pins the number of candles on screen.
    const fixed = Number(new URLSearchParams(window.location.search).get("candles"));
    if (renderer && fixed > 0) renderer.setFixedCount(fixed);
  }, [renderer]);

  const options = CANDLE_INTERVALS_S.map((seconds) => ({
    value: seconds,
    label: t(`panel.price.interval.${seconds}`),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      subtitle={t("panel.price.subtitle")}
      legend={
        <Legend
          edge="header"
          items={[
            { shape: "line", colour: "ink", label: t("panel.heatmap.legend.mid") },
            ...(store.feed.caps?.reference !== false ? [{ shape: "line" as const, colour: "dotted" as const, label: t("panel.heatmap.legend.ref") }] : []),
          ]}
        />
      }
      toolbar={<Choice<CandleIntervalS> label={t("panel.price.interval")} value={interval} options={options} onChange={setIntervalS} testId="price-interval" />}
    />
  );
}

const plugin: PanelPlugin = {
  id: "price",
  title: "panel.price.title",
  Component: PricePanel,
};

export default plugin;

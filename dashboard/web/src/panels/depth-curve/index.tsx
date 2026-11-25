import { useEffect, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Choice } from "../../ui";
import { useFeedStore, usePolled } from "../shared/context";
import { Legend } from "../shared/Legend";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { DepthCurveRenderer } from "./renderer";

/** Half-widths offered, in basis points (design: ±1 · 5 · 10 · 50 pb). */
const RANGES_BP = [1, 5, 10, 50];

function DepthCurvePanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [rangeBp, setRangeBp] = useState(10);
  const { containerRef, renderer } = useRenderer(
    (container) => new DepthCurveRenderer(container, store, t, fmt),
    [store],
  );
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setRangeBp(rangeBp), [renderer, rangeBp]);
  const totals = usePolled(() => {
    const x = renderer?.totals;
    return x ? [x.bid, x.ask, x.bidNear, x.askNear].join("|") : "";
  });
  const [bid, ask, bidNear, askNear] = totals ? totals.split("|").map((v) => Number(v) * store.feed.lot_size) : [Number.NaN, Number.NaN, Number.NaN, Number.NaN];
  const unit = t("unit.base");

  // Keys as in the design (±1 · 5 · 10 · 50 pb); the menu of a narrow header names every option in full.
  const keys = RANGES_BP.map((bp, i) => ({
    value: bp,
    label: i === 0 ? `±${fmt.integer(bp)}` : i === RANGES_BP.length - 1 ? `${fmt.integer(bp)} ${t("unit.bp")}` : fmt.integer(bp),
  }));
  const options = RANGES_BP.map((bp) => ({ value: bp, label: t("panel.depthCurve.rangeBp", { bp: fmt.integer(bp) }) }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      instant
      toolbar={<Choice<number> label={t("panel.depthCurve.range")} value={rangeBp} options={options} keys={keys} onChange={setRangeBp} testId="depth-range" />}
      status={
        bidNear === bidNear ? (
          <span>{t("panel.depthCurve.foot", { unit, bid: fmt.fixed(bidNear, 1), ask: fmt.fixed(askNear, 1), bp: fmt.integer(1), bpUnit: t("unit.bp") })}</span>
        ) : undefined
      }
    >
      <Legend
        side="right"
        items={[
          { shape: "square", colour: "bid", label: bid === bid ? t("panel.depthCurve.total", { side: "bid", qty: fmt.fixed(bid, 1), unit }) : "bid" },
          { shape: "square", colour: "ask", label: ask === ask ? t("panel.depthCurve.total", { side: "ask", qty: fmt.fixed(ask, 1), unit }) : "ask" },
        ]}
      />
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "depth-curve",
  title: "panel.depthCurve.title",
  Component: DepthCurvePanel,
};

export default plugin;

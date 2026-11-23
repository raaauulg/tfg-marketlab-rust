import { useEffect, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Field, Segmented } from "../../ui";
import { useFeedStore } from "../shared/context";
import { Legend } from "../shared/Legend";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { DepthCurveRenderer } from "./renderer";

/** Half-widths offered, in basis points; 0 is the whole book. */
const RANGES_BP = [1, 5, 10, 50, 0];

function DepthCurvePanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [rangeBp, setRangeBp] = useState(5);
  const { containerRef, renderer } = useRenderer(
    (container) => new DepthCurveRenderer(container, store, t, fmt),
    [store],
  );
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setRangeBp(rangeBp), [renderer, rangeBp]);

  const options = RANGES_BP.map((bp) => ({
    value: bp,
    label: bp === 0 ? t("panel.depthCurve.rangeAll") : t("panel.depthCurve.rangeBp", { bp }),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      toolbar={
        <Field label={t("panel.depthCurve.range")}>
          <Segmented<number> label={t("panel.depthCurve.range")} value={rangeBp} options={options} onChange={setRangeBp} />
        </Field>
      }
    >
      <Legend
        side="right"
        items={[
          { shape: "area", colour: "bid", label: t("panel.depthCurve.bid") },
          { shape: "area", colour: "ask", label: t("panel.depthCurve.ask") },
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

import { useEffect, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Button, Field, MinusIcon, PlusIcon, Segmented, TargetIcon } from "../../ui";
import { useFeedStore } from "../shared/context";
import { Legend } from "../shared/Legend";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { HeatmapRenderer } from "./renderer";

const WINDOWS_S = [30, 60, 120, 300, 600];

function HeatmapPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [windowS, setWindowS] = useState(120);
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
      toolbar={
        <>
          <Field label={t("panel.heatmap.window")}>
            <Segmented<number> label={t("panel.heatmap.window")} value={windowS} options={windows} onChange={setWindowS} />
          </Field>
          <Button label={t("panel.heatmap.zoomOut")} icon={<MinusIcon />} onClick={() => renderer?.zoomBy(1 / 1.5)} />
          <Button label={t("panel.heatmap.zoomIn")} icon={<PlusIcon />} onClick={() => renderer?.zoomBy(1.5)} />
          <Button label={t("panel.heatmap.follow")} icon={<TargetIcon />} pressed={follow} onClick={() => setFollow(!follow)}>
            {t("panel.heatmap.follow")}
          </Button>
        </>
      }
    >
      {renderer && !renderer.available && <p className="ml-panel__message">{t("app.webglUnavailable")}</p>}
      <Legend
        items={[
          { shape: "area", colour: "heat-bid", label: t("panel.heatmap.legend.bid") },
          { shape: "area", colour: "heat-ask", label: t("panel.heatmap.legend.ask") },
          { shape: "dot", colour: "bid-strong", label: t("panel.heatmap.legend.buys") },
          { shape: "dot", colour: "ask-strong", label: t("panel.heatmap.legend.sells") },
          { shape: "line", colour: "bid-strong", label: t("panel.heatmap.legend.bestBid") },
          { shape: "line", colour: "ask-strong", label: t("panel.heatmap.legend.bestAsk") },
          { shape: "line", colour: "ink", label: t("panel.heatmap.legend.mid") },
          ...(store.feed.caps?.reference !== false ? [{ shape: "line" as const, colour: "dotted" as const, label: t("panel.heatmap.legend.ref") }] : []),
        ]}
      />
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "heatmap",
  title: "panel.heatmap.title",
  Component: HeatmapPanel,
};

export default plugin;

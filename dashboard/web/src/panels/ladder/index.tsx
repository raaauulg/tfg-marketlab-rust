import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Button, Field, Segmented, TargetIcon } from "../../ui";
import { useFeedStore, usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { LadderRenderer, type LadderLabels } from "./renderer";

/** Row sizes offered, in ticks. */
const GROUPS = [1, 10, 100, 1000];

function LadderPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [group, setGroup] = useState(1);
  const [centered, setCentered] = useState(true);
  const labels = useMemo<LadderLabels>(
    () => ({
      cumBid: t("panel.ladder.col.cumBid", { unit: t("unit.base") }),
      bid: t("panel.ladder.col.bid", { unit: t("unit.base") }),
      price: t("panel.ladder.col.price", { unit: t("unit.quote") }),
      ask: t("panel.ladder.col.ask", { unit: t("unit.base") }),
      cumAsk: t("panel.ladder.col.cumAsk", { unit: t("unit.base") }),
    }),
    [t],
  );
  const { containerRef, renderer } = useRenderer(
    (container) => new LadderRenderer(container, store, fmt, labels, { onCenterChange: setCentered }),
    [store],
  );
  useEffect(() => renderer?.setI18n(fmt, labels), [renderer, fmt, labels]);
  useEffect(() => renderer?.setGroup(group), [renderer, group]);
  useEffect(() => renderer?.setCentered(centered), [renderer, centered]);

  const bids = usePolled(() => store.book.bids.length);
  const asks = usePolled(() => store.book.asks.length);
  const tick = store.feed.tick_size;
  const options = GROUPS.map((ticks) => ({
    value: ticks,
    label: fmt.fixed(ticks * tick, Math.max(0, Math.round(-Math.log10(ticks * tick)))),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      status={t("panel.ladder.levels", { bids: fmt.integer(bids), asks: fmt.integer(asks) })}
      toolbar={
        <>
          <Field label={t("panel.ladder.group")}>
            <Segmented<number> label={t("panel.ladder.group")} value={group} options={options} onChange={setGroup} />
          </Field>
          <Button label={t("panel.ladder.center")} icon={<TargetIcon />} pressed={centered} onClick={() => setCentered(!centered)} />
        </>
      }
    />
  );
}

const plugin: PanelPlugin = {
  id: "ladder",
  title: "panel.ladder.title",
  Component: LadderPanel,
};

export default plugin;

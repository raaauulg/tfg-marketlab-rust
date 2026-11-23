import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Button, Field, Select } from "../../ui";
import { useFeedStore, usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { TapeRenderer, type TapeLabels } from "./renderer";

/** Minimum sizes offered by the filter, in base units; 0 shows every trade. */
const FILTERS = [0, 0.01, 0.1, 1];

function TapePanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [minQty, setMinQty] = useState(0);
  const [live, setLive] = useState(true);
  const labels = useMemo<TapeLabels>(
    () => ({
      time: t("panel.tape.col.time"),
      price: t("panel.tape.col.price", { unit: t("unit.quote") }),
      qty: t("panel.tape.col.qty", { unit: t("unit.base") }),
    }),
    [t],
  );
  const { containerRef, renderer } = useRenderer(
    (container) => new TapeRenderer(container, store, fmt, labels, { onLiveChange: setLive }),
    [store],
  );
  useEffect(() => renderer?.setI18n(fmt, labels), [renderer, fmt, labels]);
  useEffect(() => renderer?.setMinLots(minQty / store.feed.lot_size), [renderer, minQty, store]);
  const count = usePolled(() => store.trades.count);

  const options = FILTERS.map((qty) => ({
    value: qty,
    label: qty === 0 ? t("panel.tape.filterAll") : t("panel.tape.filterValue", { qty: fmt.compact(qty), unit: t("unit.base") }),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      status={t("panel.tape.count", { n: fmt.integer(count) })}
      toolbar={
        <>
          <Field label={t("panel.tape.filter")}>
            <Select<number> label={t("panel.tape.filter")} value={minQty} options={options} onChange={setMinQty} />
          </Field>
          {!live && (
            <Button
              label={t("panel.tape.live")}
              onClick={() => {
                renderer?.goLive();
                setLive(true);
              }}
            >
              {t("panel.tape.live")}
            </Button>
          )}
        </>
      }
    />
  );
}

const plugin: PanelPlugin = {
  id: "tape",
  title: "panel.tape.title",
  Component: TapePanel,
};

export default plugin;

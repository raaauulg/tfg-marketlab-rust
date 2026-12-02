import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Button, DownIcon, Select, UpIcon } from "../../ui";
import { useFeedStore, usePolled } from "../shared/context";
import { tradesEndAt, useInstant } from "../shared/instant";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { TapeRenderer, type TapeLabels } from "./renderer";

/** Minimum sizes offered by the filter, in base units; 0 shows every trade. */
const FILTERS = [0, 0.01, 0.1, 1];
/** Window of the summary in the footer, in seconds. */
const SUMMARY_S = 60;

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
      taker: t("panel.tape.col.taker"),
      own: t("family.own"),
      seeded: t("family.seeded"),
    }),
    [t],
  );
  const { containerRef, renderer } = useRenderer(
    (container) => new TapeRenderer(container, store, fmt, labels, { onLiveChange: setLive }),
    [store],
  );
  useEffect(() => renderer?.setI18n(fmt, labels), [renderer, fmt, labels]);
  useEffect(() => renderer?.setMinLots(minQty / store.feed.lot_size), [renderer, minQty, store]);

  // Trades and volume of the last minute of session time, or of the minute before the fixed instant.
  const instant = useInstant((state) => state.tNs);
  const readSummary = (): string => {
    const trades = store.trades;
    const end = instant === null ? trades.count : tradesEndAt(store, instant);
    const from = (instant ?? store.timeNs) - SUMMARY_S * 1e9;
    let n = 0;
    let lots = 0;
    for (let seq = end - 1; seq >= trades.first; seq--) {
      const at = seq & trades.mask;
      if (trades.ts[at] < from) break;
      n++;
      lots += trades.q[at];
    }
    return `${n}:${lots}`;
  };
  const polled = usePolled(readSummary);
  const summary = instant === null ? polled : readSummary();
  const [trades, lots] = summary.split(":").map(Number);

  const options = FILTERS.map((qty) => ({
    value: qty,
    label: qty === 0 ? t("panel.tape.filterAll") : t("panel.tape.filterValue", { qty: fmt.fixed(qty, 3), unit: t("unit.base") }),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      instant
      status={
        <>
          <span className="ml-legend__item">
            <UpIcon size={8} className="ml-tape__buy" />
            {t("panel.tape.buy")}
          </span>
          <span className="ml-legend__item">
            <DownIcon size={8} className="ml-tape__sell" />
            {t("panel.tape.sell")}
          </span>
          <span className="ml-muted" data-collapse="1">
            {t("panel.tape.summary", { s: fmt.integer(SUMMARY_S), n: fmt.integer(trades), qty: fmt.fixed(lots * store.feed.lot_size, 2), unit: t("unit.base") })}
          </span>
        </>
      }
      toolbar={
        <>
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
          <Select<number> label={t("panel.tape.filter")} prefix={t("panel.tape.filter")} value={minQty} options={options} onChange={setMinQty} testId="tape-filter" />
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

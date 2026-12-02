// The book as the protagonist (layout B): «antes · ahora · acumulado» on one price axis, with the price of the
// moment in the header and the zones named above them.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { useI18n } from "../../i18n";
import { Button, Kbd, PauseIcon, Select, TargetIcon } from "../../ui";
import { WINDOWS_S } from "../heatmap";
import { useFeedStore, usePolled } from "../shared/context";
import { instantView, tradesEndAt, useInstant } from "../shared/instant";
import { Legend } from "../shared/Legend";
import { PanelFrame, useHeaderFit } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { BookFocusRenderer } from "./renderer";
import "./book-focus.css";

/** Row sizes offered, in ticks. */
const GROUPS = [1, 10, 100, 1000];
const DEFAULT_WINDOW_S = 120;

/** The price of the moment (or of the fixed instant): the last trade, and the mid and the spread under it. */
function PriceBlock(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const instant = useInstant((state) => state.tNs);
  const read = (): string => {
    const trades = store.trades;
    const view = instantView(store, instant);
    const end = view.kind === "live" ? trades.count : view.kind === "at" ? tradesEndAt(store, view.tNs) : -1;
    const last = end > trades.first ? trades.p[(end - 1) & trades.mask] : Number.NaN;
    const book = view.kind === "live" ? store.book : view.kind === "at" ? view.book : null;
    const bid = book && book.bids.bestIndex >= 0 ? book.bids.prices[book.bids.bestIndex] : Number.NaN;
    const ask = book && book.asks.bestIndex >= 0 ? book.asks.prices[book.asks.bestIndex] : Number.NaN;
    return `${last}|${bid}|${ask}`;
  };
  const polled = usePolled(read, 250);
  const summary = instant === null ? polled : read();
  const [last, bid, ask] = summary.split("|").map(Number);
  const tick = store.feed.tick_size;
  const decimals = Math.max(0, Math.round(-Math.log10(tick)));
  const spread = ask - bid;
  return (
    <span className="ml-focus-price" data-testid="book-focus-price">
      <span className="ml-focus-price__value">{fmt.fixed(store.priceOf(last), decimals)}</span>
      <span className="ml-muted">{t("unit.quote")}</span>
      {spread === spread && (
        <span className="ml-focus-price__touch" data-collapse="3">
          {t("panel.ladder.mid")} <span className="ml-strong">{fmt.fixed(store.priceOf((bid + ask) / 2), decimals + 1)}</span> · {t("panel.ladder.spread")}{" "}
          <span className="ml-strong">
            {fmt.fixed(spread * tick, decimals)} {t("unit.quote")}
          </span>{" "}
          · {t(spread === 1 ? "panel.ladder.tick" : "panel.ladder.ticks", { n: fmt.integer(spread) })}
        </span>
      )}
    </span>
  );
}

function BookFocusPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const paused = useApp((state) => state.status === "paused");
  const atInstant = useInstant((state) => state.tNs !== null);
  const [group, setGroup] = useState(1);
  const [centered, setCentered] = useState(true);
  const [windowS, setWindowS] = useState(DEFAULT_WINDOW_S);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const beforeRef = useRef<HTMLSpanElement | null>(null);
  useHeaderFit(beforeRef);
  const { containerRef, renderer } = useRenderer(
    (container) => new BookFocusRenderer(container, store, t, fmt, { onCenterChange: setCentered }),
    [store],
  );
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setGroup(group), [renderer, group]);
  useEffect(() => renderer?.setCentered(centered), [renderer, centered]);
  useEffect(() => renderer?.setWindowSeconds(windowS), [renderer, windowS]);

  const tick = store.feed.tick_size;
  const groups = GROUPS.map((ticks) => ({ value: ticks, label: fmt.fixed(ticks * tick, Math.max(0, Math.round(-Math.log10(ticks * tick)))) }));
  const retainedS = ((store.depth?.capacity ?? 0) * store.quantumNs) / 1e9;
  const windows = WINDOWS_S.filter((seconds) => seconds <= retainedS).map((seconds) => ({
    value: seconds,
    label: seconds < 60 ? t("time.seconds", { n: seconds }) : t("time.minutes", { n: seconds / 60 }),
  }));
  const windowLabel = windows.find((option) => option.value === windowS)?.label ?? "";
  const unit = t("unit.base");

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      subtitle={t("panel.bookFocus.subtitle")}
      bodyRef={bodyRef}
      instant
      toolbar={
        <>
          <PriceBlock />
          <Select<number> label={t("panel.ladder.group")} prefix={t("panel.ladder.group")} value={group} options={groups} onChange={setGroup} testId="focus-group" />
          <Button label={t("panel.ladder.center")} icon={<TargetIcon />} pressed={centered} onClick={() => setCentered(!centered)} testId="focus-center">
            {t("panel.ladder.centered")}
          </Button>
          <Select<number> label={t("panel.heatmap.window")} prefix={t("panel.heatmap.window")} value={windowS} options={windows} onChange={setWindowS} testId="focus-window" />
        </>
      }
    >
      <div className="ml-focus">
        <div className="ml-focus__zones">
          <span className="ml-focus__zone" ref={beforeRef}>
            <span className="ml-focus__zone-name">{t("panel.bookFocus.before")}</span>
            <span className="ml-muted" data-collapse="1">
              {t("panel.bookFocus.beforeNote", { window: windowLabel })}
            </span>
            <span data-collapse="2">
              <Legend
              edge="header"
              items={[
                { shape: "line", colour: "ink", label: t("panel.heatmap.legend.mid") },
                { shape: "dot", colour: "bid-strong", label: t("panel.bookFocus.buy") },
                { shape: "dot", colour: "ask-strong", label: t("panel.bookFocus.sell") },
              ]}
              />
            </span>
          </span>
          <span className="ml-focus__zone">
            <span className="ml-focus__zone-name">{t("panel.bookFocus.now")}</span>
            <span className="ml-muted">{t("panel.bookFocus.nowNote", { quote: t("unit.quote"), unit })}</span>
          </span>
          <span className="ml-focus__zone">
            <span className="ml-focus__zone-name">{t("panel.bookFocus.cum")}</span>
            <span className="ml-muted">{unit}</span>
          </span>
        </div>
        <div className="ml-focus__plots" ref={containerRef}>
          {paused && !atInstant && (
            <span className="ml-focus__frozen" data-testid="focus-frozen">
              <PauseIcon size={11} />
              <span>{t("panel.bookFocus.frozen")}</span>
              <span className="ml-muted">
                <Kbd>{t("key.space")}</Kbd> {t("panel.bookFocus.resume")} · <Kbd>.</Kbd> {t("panel.bookFocus.step", { ms: fmt.integer(store.quantumNs / 1e6) })}
              </span>
            </span>
          )}
        </div>
        {renderer && !renderer.available && <p className="ml-panel__message">{t("app.webglUnavailable")}</p>}
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "book-focus",
  title: "panel.bookFocus.title",
  Component: BookFocusPanel,
};

export default plugin;

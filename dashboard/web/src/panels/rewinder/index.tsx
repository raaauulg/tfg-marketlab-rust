// The rewinder of «Línea de tiempo»: the whole retained session under the lanes, with the warm-up, the events
// and the visible window of the lanes. Drag the window, click a place or an event, step from event to event, or
// go back to «en directo».

import { useEffect, type ReactElement } from "react";
import { useMarks } from "../../core/marks";
import { useI18n } from "../../i18n";
import { Button, ChevronLeftIcon, ChevronRightIcon, FlagIcon, RewindIcon, Select, WarningIcon } from "../../ui";
import { useFeedStore, usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import { useTimelineView, VIEW_WINDOWS_S } from "../timeline/view";
import type { PanelPlugin } from "../types";
import { moveWindow, retainedSpan, RewinderRenderer, sessionEvents } from "./renderer";
import "./rewinder.css";

function RewinderPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const windowS = useTimelineView((state) => state.windowS);
  const headNs = useTimelineView((state) => state.headNs);
  const setWindow = useTimelineView((state) => state.setWindow);
  const setHead = useTimelineView((state) => state.setHead);
  const marks = useMarks((state) => state.marks);
  const { containerRef, renderer } = useRenderer((container) => new RewinderRenderer(container, store, t, fmt), [store]);
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  const spanText = usePolled(() => {
    const span = retainedSpan(store);
    return `${span.fromNs}|${span.toNs}`;
  }, 1000);
  const [fromNs, toNs] = spanText.split("|").map(Number);

  // A window pinned before what is retained (after a jump in a recording) moves to the oldest place it can be.
  useEffect(() => {
    if (headNs !== null && Number.isFinite(fromNs) && headNs - windowS * 1e9 < fromNs) moveWindow(store, fromNs + windowS * 1e9);
  }, [store, headNs, fromNs, windowS]);

  const warmup = marks.find((mark) => mark.kind === "warmup" && (mark.feed === undefined || mark.feed === store.feed.feed));
  // The spans a trading calendar keeps closed (protocol draft 7) have their own key; a market without a calendar has none.
  const closed = marks.some((mark) => mark.kind === "closed" && (mark.feed === undefined || mark.feed === store.feed.feed));
  const centre = (headNs ?? toNs) - (windowS * 1e9) / 2;
  const events = sessionEvents(store, fromNs, toNs);
  const previous = [...events].reverse().find((mark) => mark.tsNs < centre - store.quantumNs);
  const next = events.find((mark) => mark.tsNs > centre + store.quantumNs);
  const windows = VIEW_WINDOWS_S.map((seconds) => ({
    value: seconds,
    label: seconds < 60 ? t("time.seconds", { n: seconds }) : t("time.minutes", { n: seconds / 60 }),
  }));

  return (
    <PanelFrame panelId={plugin.id} title={plugin.title} bare>
      <div className="ml-rewinder">
        <div className="ml-rewinder__bar">
          <RewindIcon />
          <span className="ml-rewinder__title">{t("panel.rewinder.title")}</span>
          <span className="ml-muted" data-collapse="2">
            {t("panel.rewinder.note", { from: fmt.clock(Number.isFinite(fromNs) ? fromNs : 0, 0) })}
          </span>
          <span className="ml-rewinder__buttons">
            <Button
              label={t("panel.rewinder.previous")}
              icon={<ChevronLeftIcon />}
              disabled={!previous}
              onClick={() => previous && moveWindow(store, previous.tsNs + (windowS * 1e9) / 2)}
              testId="rewinder-previous"
            >
              {t("panel.rewinder.previous")}
            </Button>
            <Button label={t("panel.rewinder.next")} disabled={!next} onClick={() => next && moveWindow(store, next.tsNs + (windowS * 1e9) / 2)} testId="rewinder-next">
              {t("panel.rewinder.next")}
              <ChevronRightIcon />
            </Button>
            <Select<number> label={t("panel.rewinder.window")} prefix={t("panel.rewinder.window")} value={windowS} options={windows} onChange={setWindow} testId="rewinder-window" />
          </span>
          <span className="ml-panel__spacer" />
          <span className="ml-rewinder__legend" data-collapse="1">
            <span className="ml-rewinder__key">
              <span className="ml-rewinder__swatch ml-rewinder__swatch--warmup" />
              {t("panel.rewinder.legend.warmup")}
            </span>
            <span className="ml-rewinder__key">
              <span className="ml-rewinder__swatch ml-rewinder__swatch--window" />
              {t("panel.rewinder.legend.window")}
            </span>
            {closed && (
              <span className="ml-rewinder__key" data-testid="rewinder-legend-closed">
                <span className="ml-rewinder__swatch ml-rewinder__swatch--closed" />
                {t("panel.rewinder.legend.closed")}
              </span>
            )}
            <span className="ml-rewinder__key">
              <FlagIcon className="ml-rewinder__flag" />
              {t("panel.rewinder.legend.injection")}
            </span>
            <span className="ml-rewinder__key">
              <WarningIcon className="ml-rewinder__alert" />
              {t("panel.rewinder.legend.alert")}
            </span>
          </span>
          <Button label={t("panel.rewinder.live")} pressed={headNs === null} onClick={() => setHead(null)} testId="rewinder-live">
            <span className="ml-rewinder__live-dot" />
            {t("panel.rewinder.live")}
          </Button>
        </div>
        <div className="ml-rewinder__body">
          <div className="ml-rewinder__warmup" data-testid="rewinder-warmup">
            <span>{t("panel.rewinder.warmup")}</span>
            <span className="ml-muted">
              {warmup ? `${fmt.clock(warmup.tsNs, 0)} – ${fmt.clock(warmup.endNs ?? warmup.tsNs, 0)}` : t("panel.rewinder.noWarmup")}
            </span>
          </div>
          <div className="ml-rewinder__track" ref={containerRef} data-testid="rewinder-track" />
        </div>
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "rewinder",
  title: "panel.rewinder.title",
  Component: RewinderPanel,
};

export default plugin;

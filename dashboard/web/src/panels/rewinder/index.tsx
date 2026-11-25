// The rewinder of «Línea de tiempo»: the whole retained session under the lanes, with the warm-up, the events
// and the visible window of the lanes. Drag the window, click a place or an event, step from event to event, or
// go back to «en directo».

import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { useMarks } from "../../core/marks";
import { useI18n } from "../../i18n";
import { Button, ChevronLeftIcon, ChevronRightIcon, FlagIcon, RewindIcon, Select, WarningIcon } from "../../ui";
import type { FeedStore } from "../../core/store";
import { useFeedStore, usePolled } from "../shared/context";
import { gotoInstant, instantSpan } from "../shared/instant";
import { PanelFrame, useHeaderFit } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import { useTimelineView, VIEW_WINDOWS_S } from "../timeline/view";
import type { PanelPlugin } from "../types";
import { moveWindow, retainedSpan, revealInstant, RewinderRenderer, sessionEvents } from "./renderer";
import "./rewinder.css";

/**
 * «Ir a»: a session time (hh:mm:ss or hh:mm:ss,d) that fixes the instant there and brings the window to it. Its
 * tooltip says what is in memory; a time outside it, or that is not a time, is refused with a sentence that says
 * why, in place of the note of the bar.
 */
function GotoInstant({ store, onMessage }: { store: FeedStore; onMessage(message: string | null): void }): ReactElement {
  const { t, fmt } = useI18n();
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  const span = usePolled(() => {
    const value = instantSpan(store);
    return value ? `${value.fromNs}|${value.toNs}` : "";
  }, 1000);
  const [fromNs, toNs] = span ? span.split("|").map(Number) : [Number.NaN, Number.NaN];
  const sep = fmt.decimalSeparator;
  const title = span ? t("instant.gotoTitle", { sep, from: fmt.clock(fromNs, 1), to: fmt.clock(toNs, 1) }) : t("instant.gotoEmpty");
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const outcome = gotoInstant(store, text);
    setInvalid(outcome.kind !== "fixed");
    if (outcome.kind === "fixed") {
      revealInstant(store, outcome.tNs);
      onMessage(null);
    } else if (outcome.kind === "invalid") onMessage(t("instant.gotoInvalid", { text: text.trim(), sep }));
    else if (outcome.kind === "empty") onMessage(t("instant.gotoEmpty"));
    else onMessage(t("instant.gotoOutside", { clock: fmt.clock(outcome.tNs, 1), from: fmt.clock(outcome.span.fromNs, 1), to: fmt.clock(outcome.span.toNs, 1) }));
  };
  return (
    <form className="ml-rewinder__goto" onSubmit={submit} data-testid="rewinder-goto">
      <label className="ml-field">
        <span>{t("instant.goto")}</span>
        <input
          className="ml-input ml-rewinder__goto-input"
          type="text"
          inputMode="decimal"
          value={text}
          placeholder={fmt.clock(0, 1)}
          aria-label={title}
          aria-invalid={invalid || undefined}
          title={title}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setText(event.target.value);
            setInvalid(false);
            onMessage(null);
          }}
          data-testid="rewinder-goto-input"
        />
      </label>
    </form>
  );
}

function RewinderPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const windowS = useTimelineView((state) => state.windowS);
  const headNs = useTimelineView((state) => state.headNs);
  const setWindow = useTimelineView((state) => state.setWindow);
  const setHead = useTimelineView((state) => state.setHead);
  const marks = useMarks((state) => state.marks);
  const [gotoMessage, setGotoMessage] = useState<string | null>(null);
  // The bar keeps to one line: its optional parts (`data-collapse`) give way when it is short of room.
  const barRef = useRef<HTMLDivElement | null>(null);
  useHeaderFit(barRef);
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
        <div className="ml-rewinder__bar" ref={barRef}>
          <RewindIcon />
          <span className="ml-rewinder__title">{t("panel.rewinder.title")}</span>
          {/* Keyed apart: the note may have been hidden by the fit of the bar, and the message must not reuse it. */}
          {gotoMessage ? (
            <span key="goto-message" className="ml-rewinder__goto-message" role="alert" data-testid="rewinder-goto-message">
              {gotoMessage}
            </span>
          ) : (
            <span key="note" className="ml-muted" data-collapse="2">
              {t("panel.rewinder.note", { from: fmt.clock(Number.isFinite(fromNs) ? fromNs : 0, 0) })}
            </span>
          )}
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
          <GotoInstant store={store} onMessage={setGotoMessage} />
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

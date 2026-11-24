// The notice of a fired alert (design: «Estado · Alerta disparada»): over a quiet corner of a plot, the
// severity and the rule, how long it has held and against what, and three actions: see it in time, pause the
// session there, and silence these notices for a minute. It goes away on its own after a while.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { useAlertLog, useAlertRules } from "../alerts/store";
import type { AlertFiring } from "../alerts/types";
import { useI18n } from "../i18n";
import { useTimelineView } from "../panels/timeline/view";
import { moveWindow } from "../panels/rewinder/renderer";
import { STUDIES } from "../studies/registry";
import { SEVERITY_KEYS, valueText } from "../studies/ui/format";
import { StatusIcon } from "../studies/ui/icons";
import { Button, CloseIcon, readTheme } from "../ui";
import { useLayoutChoice } from "../workspace/layoutChoice";
import { useApp } from "./appState";
import { useUi } from "./uiState";
import "./toast.css";

/** How long a notice stays, in ms of wall time. */
const SHOW_MS = 15_000;
/** How long «Silenciar» keeps notices away, in ms. */
const SILENCE_MS = 60_000;

let silencedUntil = 0;

export function AlertToast(): ReactElement | null {
  const { t, fmt } = useI18n();
  const firings = useAlertLog((state) => state.firings);
  const unread = useAlertLog((state) => state.unread);
  const rules = useAlertRules((state) => state.rules);
  const canPause = useApp((state) => state.capabilities.pause);
  const [shown, setShown] = useState<AlertFiring | null>(null);
  const seenUnread = useRef(unread);
  const seenId = useRef<string | null>(null);
  const toastRef = useRef<HTMLDivElement>(null);

  // A firing that notifies raises the unread count: show the newest one.
  useEffect(() => {
    const before = seenUnread.current;
    seenUnread.current = unread;
    if (unread <= before || firings.length === 0) return;
    const latest = firings[firings.length - 1];
    if (latest.id === seenId.current || Date.now() < silencedUntil) return;
    seenId.current = latest.id;
    setShown(latest);
  }, [unread, firings]);

  // Keep the shown firing up to date (its end arrives later) and let it go after a while.
  const current = shown ? (firings.findLast((firing) => firing.id === shown.id) ?? shown) : null;
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), SHOW_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  // The notice never covers the header of a panel, the touch of the book or any text: it sits over the part of
  // a plot that matters least. In «Línea de tiempo», over the lanes left of «now» and below the time axis; in
  // «Terminal denso», at the bottom left of the depth over time (the oldest history), above its time axis; in
  // «Libro protagonista», at the bottom left of the zone «Antes», above the notice of the frozen book. Without
  // that plot on screen it keeps its place under the first headers. In the Laboratorio it sits at the bottom left
  // of the plots of A and B (the oldest history of A), away from the controls of the injections and the desk.
  const market = useLayoutChoice((state) => state.market);
  const screen = useUi((state) => state.screen);
  const [anchor, setAnchor] = useState<CSSProperties | undefined>(undefined);
  useLayoutEffect(() => {
    if (!shown) {
      setAnchor(undefined);
      return;
    }
    const toastWidth = (): number => toastRef.current?.getBoundingClientRect().width ?? 0;
    let target: Element | null = null;
    const place = (): void => {
      const theme = readTheme();
      const lab = screen === "laboratorio" ? document.querySelector('[data-testid="ab-plot"]') : null;
      const labBox = lab?.getBoundingClientRect();
      if (market === "linea-de-tiempo" && !(labBox && labBox.width > 0)) {
        const lanes = document.querySelector('[data-testid="panel-timeline"] .ml-timeline__plots') ?? document.querySelector('[data-testid="panel-timeline"]');
        target = lanes;
        if (!lanes) return setAnchor(undefined);
        const box = lanes.getBoundingClientRect();
        return setAnchor({ top: box.top + theme.laneAxisHeight + theme.space4, right: window.innerWidth - box.right + theme.laneScaleWidth + theme.space5 });
      }
      // The box of the plot (left, right, bottom above its time axis) whose bottom left corner the notice takes.
      let plot: { left: number; right: number; top: number; bottom: number } | null = null;
      if (lab && labBox && labBox.width > 0) {
        target = lab;
        // From the left edge of A; where A is narrower than the notice, it reaches into the history of B.
        plot = { left: labBox.left, right: labBox.right - theme.space5, top: labBox.top, bottom: labBox.bottom - theme.axisHeight };
      } else if (market === "terminal-denso") {
        const canvas = document.querySelector('[data-testid="panel-heatmap"] .ml-panel__overlay-canvas');
        target = canvas;
        const box = canvas?.getBoundingClientRect();
        if (box && box.width > 0) plot = { left: box.left, right: box.right, top: box.top, bottom: box.bottom - theme.axisHeight };
      } else if (market === "libro-protagonista") {
        const plots = document.querySelector('[data-testid="panel-book-focus"] .ml-focus__plots');
        const zone = document.querySelector('[data-testid="panel-book-focus"] .ml-focus__zone');
        target = plots;
        const box = plots?.getBoundingClientRect();
        const before = zone?.getBoundingClientRect();
        const frozen = plots?.querySelector('[data-testid="focus-frozen"]')?.getBoundingClientRect();
        if (box && before && box.width > 0) {
          plot = { left: box.left, right: before.right, top: box.top, bottom: frozen && frozen.height > 0 ? frozen.top - theme.space4 + theme.space5 : box.bottom - theme.axisHeight };
        }
      }
      const width = toastWidth();
      const height = toastRef.current?.getBoundingClientRect().height ?? 0;
      if (!plot || plot.right - plot.left < width + 2 * theme.space5 || plot.bottom - plot.top < height + 2 * theme.space5) return setAnchor(undefined);
      setAnchor({ top: "auto", right: "auto", left: plot.left + theme.space5, bottom: window.innerHeight - plot.bottom + theme.space5 });
    };
    place();
    // The plot moves when the dock is resized, and the book shows its frozen notice on pause.
    const observer = new ResizeObserver(place);
    if (target) observer.observe(target);
    const mutations = new MutationObserver(place);
    if (target && market === "libro-protagonista") mutations.observe(target, { childList: true });
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [shown, market, screen]);
  // «Real frente a simulado» has no room the notice could take without covering a column: the alerts of the
  // session stay in their log (and its count in the bar) and are not raised over the screen.
  if (!current || screen === "real-simulado") return null;

  const rule = rules.find((candidate) => candidate.id === current.ruleId);
  const name = current.name ?? (current.nameKey ? t(current.nameKey) : (rule?.name ?? (rule?.nameKey ? t(rule.nameKey) : current.ruleId)));
  const condition = rule?.conditions[0];
  const study = condition ? STUDIES.get(condition.study) : undefined;
  const output = study?.outputs.find((candidate) => candidate.id === condition?.output);
  const format = (value: number): string => (output ? valueText(fmt, output, value) : fmt.fixed(value, 2));
  const value = current.values[0];
  const threshold = current.thresholds[0];
  const heldS = Math.max(0, (current.tsNs - current.sinceNs) / 1e9);
  const above = condition ? condition.op === "gt" || condition.op === "crossUp" : true;
  const detail =
    Number.isFinite(value) && Number.isFinite(threshold)
      ? t(above ? "toast.heldAbove" : "toast.heldBelow", { s: fmt.fixed(heldS, heldS < 10 ? 1 : 0), threshold: format(threshold), value: format(value) })
      : t("toast.fired");

  const seeInTime = (): void => {
    const store = useApp.getState().store;
    if (useLayoutChoice.getState().market === "linea-de-tiempo" && store) {
      moveWindow(store, current.tsNs + (useTimelineView.getState().windowS * 1e9) / 2);
    } else if (study) {
      useUi.getState().showPanel(`study-${study.id}`);
    } else {
      useUi.getState().showPanel("alerts");
    }
    setShown(null);
  };

  return (
    <div ref={toastRef} className={`ml-toast ml-toast--${current.severity}`} style={anchor} role="status" aria-live="polite" data-testid="alert-toast" data-cover="toast">
      <div className="ml-toast__head">
        <StatusIcon kind={current.severity} />
        <span className="ml-toast__title" data-multiline>
          {t(SEVERITY_KEYS[current.severity])} · {name}
        </span>
        <span className="ml-toast__time">{fmt.clock(current.tsNs, 1)}</span>
        <button type="button" className="ml-icon-btn" aria-label={t("toast.close")} title={t("toast.close")} onClick={() => setShown(null)} data-testid="toast-close">
          <CloseIcon />
        </button>
      </div>
      <p className="ml-toast__body">{detail}</p>
      <div className="ml-toast__actions">
        <Button label={t("toast.see")} variant="primary" size="bar" onClick={seeInTime} testId="toast-see">
          {t("toast.see")}
        </Button>
        {canPause && (
          <Button
            label={t("toast.pause")}
            size="bar"
            onClick={() => {
              useApp.getState().pause();
              setShown(null);
            }}
            testId="toast-pause"
          >
            {t("toast.pause")}
          </Button>
        )}
        <Button
          label={t("toast.silence", { s: fmt.integer(SILENCE_MS / 1000) })}
          size="bar"
          onClick={() => {
            silencedUntil = Date.now() + SILENCE_MS;
            setShown(null);
          }}
          testId="toast-silence"
        >
          {t("toast.silence", { s: fmt.integer(SILENCE_MS / 1000) })}
        </Button>
      </div>
    </div>
  );
}

// The bars common to every screen (design: 36 + 32 px). The first says where we are: the mark, the seven
// screens, the alert bell, the language, the help and the glossary. The second drives the session: its source,
// the transport, the simulated clock, the hash, the state of the source (achieved speed and lag), the recorder
// and the layout of the screen.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { useAlertLog } from "../alerts/store";
import { scheduler } from "../core/render/scheduler";
import type { RecordingSource } from "../core/recording/recordingSource";
import type { LiveSource } from "../core/sources/liveSource";
import { LANGS, useI18n, type Lang } from "../i18n";
import { fixedInstant } from "../panels/shared/instant";
import { useHeaderFit } from "../panels/shared/PanelFrame";
import {
  BellIcon,
  BookIcon,
  BrandMark,
  CopyIcon,
  CriticalIcon,
  GoodIcon,
  InfoIcon,
  PauseIcon,
  PlayIcon,
  Select,
  StepIcon,
  WarningIcon,
} from "../ui";
import { InstantChip } from "./InstantChip";
import { useApp } from "./appState";
import { HelpMenu } from "./HelpMenu";
import { LayoutPicker } from "./LayoutPicker";
import { MarketPhaseBadge } from "./MarketPhaseBadge";
import { useSessionModel } from "./sessionModel";
import { SourcePicker } from "./SourcePicker";
import { DoubleBadge } from "../screens/lab/DoubleBadge";
import { sortedSpeeds } from "./speeds";
import { SCREEN_INFO, SCREENS, useUi } from "./uiState";
import "./topbar.css";

/** Short form of a hash: its first four and last two characters. */
export function shortHash(hash: string): string {
  return hash.length <= 8 ? hash : `${hash.slice(0, 4)}…${hash.slice(-2)}`;
}

function download(bytes: Uint8Array, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** The alert bell: how many alerts that notify have not been seen; a click opens the alerts panel. */
function AlertBell(): ReactElement {
  const { t, fmt } = useI18n();
  const unread = useAlertLog((state) => state.unread);
  const open = (): void => {
    useAlertLog.getState().markRead();
    useUi.getState().showPanel("alerts");
  };
  const label = unread > 0 ? t("bell.unread", { n: fmt.integer(unread) }) : t("bell.none");
  return (
    <button type="button" className={`ml-bell${unread > 0 ? " ml-bell--unread" : ""}`} aria-label={label} title={label} onClick={open} data-testid="alert-bell">
      <BellIcon size={14} />
      {unread > 0 && <span className="ml-bell__count">{fmt.integer(unread)}</span>}
    </button>
  );
}

/** Navigation of the seven screens. */
function ScreenNav(): ReactElement {
  const t = useI18n((state) => state.t);
  const screen = useUi((state) => state.screen);
  const setScreen = useUi((state) => state.setScreen);
  return (
    <nav className="ml-nav" aria-label={t("nav.label")}>
      {SCREENS.map((id) => (
        <a
          key={id}
          href={id === "mercado" ? "#" : `#${id}`}
          className="ml-nav__item"
          aria-current={id === screen ? "page" : undefined}
          onClick={(event) => {
            event.preventDefault();
            setScreen(id);
          }}
          data-testid={`nav-${id}`}
        >
          {t(SCREEN_INFO[id].label)}
        </a>
      ))}
    </nav>
  );
}

/** How often the lag readout changes, in ms: a figure that changes every frame cannot be read. */
const LAG_REFRESH_MS = 250;

/**
 * The verdict of a session checked against its reference run (the `verify` event), next to the hash. A session
 * of the reference model is checked against version 1.0 and says so; one of another model is checked against a
 * run of its own: the badge names the model («Idéntico a su referencia · v1.1 experimental») and a match is not
 * shown in the colour of the validated version. When the bar is short of room the name of the model gives way (the
 * mark «Experimental» and the title still say it).
 */
function VerifyBadge(): ReactElement | null {
  const t = useI18n((state) => state.t);
  const fmt = useI18n((state) => state.fmt);
  const verify = useApp((state) => state.verify);
  const model = useSessionModel();
  if (!verify) return null;
  const match = verify.match;
  const state = match === true ? "match" : match === false ? "differs" : "none";
  const short = (value: unknown): string => (typeof value === "string" && value.length > 0 ? value : "–");
  const figures = {
    log: short(verify.log_hash),
    econ: short(verify.econ_hash),
    events: typeof verify.events === "number" ? fmt.integer(verify.events) : "–",
  };
  const title = model.reference ? t("verify.title", figures) : t("verify.model.title", { ...figures, model: model.tag, reference: short(verify.reference) });
  const text = model.reference
    ? t(state === "match" ? "verify.match" : state === "differs" ? "verify.differs" : "verify.none")
    : t(state === "match" ? "verify.model.match" : state === "differs" ? "verify.model.differs" : "verify.model.none");
  return (
    <span
      className={`ml-verify ml-verify--${state}${model.reference ? "" : " ml-verify--own"}`}
      title={title}
      data-testid="verify"
      data-state={state}
      data-model={model.id}
    >
      {state === "match" && model.reference ? <GoodIcon size={13} /> : state === "differs" ? <WarningIcon size={13} /> : <InfoIcon size={13} />}
      <span>
        {text}
        {!model.reference && <span data-collapse="2">{t("verify.model.of", { model: model.tag })}</span>}
      </span>
    </span>
  );
}

/** A persistent mark in the session bar while the session is of an experimental model (not validated). */
function ExperimentalBadge(): ReactElement | null {
  const t = useI18n((state) => state.t);
  const model = useSessionModel();
  if (!model.experimental) return null;
  return (
    <span className="ml-experimental" title={t("model.badge.title", { model: model.short })} data-testid="model-experimental" data-model={model.id}>
      <WarningIcon size={11} />
      {t("model.badge")}
    </span>
  );
}

export function TopBar(): ReactElement {
  const { t, fmt, lang, setLang } = useI18n();
  const { session, store, hello, kind, status, speed, capabilities, recorder } = useApp();
  const { play, pause, step, setSpeed, seek, startRecording, stopRecording } = useApp();
  const [copied, setCopied] = useState(false);
  const clockRef = useRef<HTMLSpanElement>(null);
  const paintRef = useRef<HTMLSpanElement>(null);
  const hashRef = useRef<HTMLSpanElement>(null);
  const achievedRef = useRef<HTMLSpanElement>(null);
  const lagRef = useRef<HTMLSpanElement>(null);
  const stateRef = useRef<HTMLSpanElement>(null);
  const progressRef = useRef<HTMLSpanElement>(null);
  const recordRef = useRef<HTMLSpanElement>(null);
  const seekRef = useRef<HTMLInputElement>(null);
  // The session bar gives up its small labels when its contents do not fit (a recording adds the seek bar, a
  // verified session the badge).
  const sessionRef = useRef<HTMLDivElement>(null);
  useHeaderFit(sessionRef);
  const seeking = useRef(false);
  const fullHash = useRef("");

  // Everything here changes many times per second: it is written straight into the page from the animation
  // loop instead of going through React.
  useEffect(() => {
    let lastMessages = session?.totals.messages ?? 0;
    let lastAt = performance.now();
    let speedAt = lastAt;
    let speedSimNs = store?.timeNs ?? 0;
    let smoothed = 0;
    let achieved = Number.NaN;
    let lagAt = -Infinity;
    const write = (element: HTMLElement | null, text: string): void => {
      if (element && element.textContent !== text) element.textContent = text;
    };
    const percent = (fraction: number): string => fmt.fixed(Math.floor(fraction * 100), 0);
    fullHash.current = "";
    return scheduler.add({
      id: "chrome",
      frame(now) {
        if (store) write(clockRef.current, fmt.clock(store.timeNs, 1));
        const hash = store?.slow?.hash;
        if (hash && hash.log !== fullHash.current) {
          fullHash.current = hash.log;
          write(hashRef.current, shortHash(hash.log));
          if (hashRef.current) hashRef.current.title = `${hash.log} · ${fmt.integer(hash.events)}`;
        }

        // Warm-up, history being filled in, or a world being materialised.
        let progress = "";
        const backfill = session?.backfillFraction ?? null;
        const live = session?.source.kind === "live" ? (session.source as LiveSource) : null;
        if (live?.materialising != null) progress = t("progress.materialising", { pct: percent(live.materialising) });
        else if (backfill !== null) progress = t("progress.backfill", { pct: percent(backfill) });
        else if (hello && (hello.session as { compare?: unknown }).compare) {
          // A comparison streams nothing before its span: how far the warm-up is comes from the server, the same
          // figure as the card of the screen (protocol §6.2).
          if (live?.warming != null) progress = t("progress.warmup", { pct: percent(Math.min(1, Math.max(0, live.warming))) });
        } else if (store && hello && hello.session.warmup_ns > 0 && store.timeNs < hello.session.warmup_ns) {
          progress = t("progress.warmup", { pct: percent(store.timeNs / hello.session.warmup_ns) });
        }
        write(progressRef.current, progress);
        if (progressRef.current) progressRef.current.hidden = progress === "";

        if (seekRef.current && !seeking.current && session?.source.kind === "recording") {
          const recording = session.source as RecordingSource;
          seekRef.current.min = String(recording.startNs / 1e9);
          seekRef.current.max = String((recording.startNs + recording.durationNs) / 1e9);
          seekRef.current.value = String((store?.timeNs ?? 0) / 1e9);
          // The fixed instant, as a mark on the track (the thumb stays where playback is).
          const instant = fixedInstant();
          const share = instant === null || recording.durationNs <= 0 ? Number.NaN : (instant - recording.startNs) / recording.durationNs;
          if (share >= 0 && share <= 1) {
            seekRef.current.dataset.instant = "";
            seekRef.current.style.setProperty("--instant-at", `${(share * 100).toFixed(2)}%`);
          } else delete seekRef.current.dataset.instant;
        }

        // The achieved speed only means something while the session plays on its own: paused, stepping or
        // filling in history, the baseline follows the clock and the readout says the requested speed.
        const pacing = useApp.getState().status === "playing" && backfill === null && live?.materialising == null;
        const simNow = store?.timeNs ?? 0;
        if (!pacing) {
          speedAt = now;
          speedSimNs = simNow;
          achieved = Number.NaN;
        } else if (now - speedAt >= 1000) {
          const measured = (simNow - speedSimNs) / 1e9 / ((now - speedAt) / 1000);
          achieved = Number.isNaN(achieved) || measured < 0 ? measured : achieved + (measured - achieved) * 0.5;
          speedAt = now;
          speedSimNs = simNow;
        }
        write(achievedRef.current, Number.isNaN(achieved) ? "" : t("transport.achieved", { x: fmt.fixed(Math.max(0, achieved), 2) }));
        // «retraso» is how late what is on screen is (end to end, from the session) for a live source; the
        // server's own pacing lag goes to the title. The synthetic source runs in the page: its pacing lag is
        // the whole of it.
        const paceLag = store?.slow?.perf?.lag_ms;
        if (now - lagAt >= LAG_REFRESH_MS || !pacing) {
          lagAt = now;
          let lagText = "";
          if (pacing && session && session.source.kind === "live") {
            const lag = session.endToEndLagMs() ?? undefined;
            if (lag !== undefined) lagText = t("transport.lagValue", { ms: fmt.fixed(lag, 0) });
            else if (session.endToEndLag().kind === "unmeasurable") lagText = t("transport.lagUnmeasurable");
          } else if (pacing && paceLag !== undefined && session?.source.kind !== "recording") {
            lagText = t("transport.lagValue", { ms: fmt.fixed(paceLag, 0) });
          }
          write(lagRef.current, lagText);
          const state = stateRef.current;
          if (state) {
            const title =
              session?.source.kind === "live" && paceLag !== undefined
                ? `${t("transport.achievedHelp")} ${t("transport.serverPace", { ms: fmt.fixed(paceLag, 0) })}`
                : t("transport.achievedHelp");
            if (state.title !== title) state.title = title;
          }
        }
        if (lagRef.current?.parentElement) lagRef.current.parentElement.hidden = lagRef.current.textContent === "";
        if (achievedRef.current?.parentElement) achievedRef.current.parentElement.hidden = achievedRef.current.textContent === "";

        smoothed += (scheduler.lastTotalMs - smoothed) * 0.1;
        if (now - lastAt >= 1000 && session) {
          const seconds = (now - lastAt) / 1000;
          const rate = (session.totals.messages - lastMessages) / seconds;
          lastMessages = session.totals.messages;
          lastAt = now;
          write(paintRef.current, `${t("perf.frame", { ms: fmt.fixed(smoothed, 1) })} · ${t("perf.feed", { rate: fmt.fixed(rate, 0) })}`);
          const started = useApp.getState().recorder?.startedAt;
          write(recordRef.current, started ? fmt.clock((Date.now() - started) * 1e6, 0).replace(/^00:/, "") : "");
        }
        return false;
      },
    });
  }, [session, store, hello, t, fmt]);

  const speeds = sortedSpeeds(capabilities.speeds).map((x) => ({
    value: x,
    label: x === 0 ? t("transport.speedMax") : t("transport.speedValue", { x: fmt.compact(x) }),
  }));
  const playing = status === "playing";
  const paused = status === "paused";

  const toggleRecording = async (): Promise<void> => {
    if (!recorder) {
      startRecording();
      return;
    }
    const bytes = await stopRecording();
    if (bytes) download(bytes, `marketlab-${hello?.session.id ?? "session"}-${new Date().toISOString().replace(/[:.]/g, "-")}.mlrec`);
  };

  const copyHash = (): void => {
    if (!fullHash.current) return;
    void navigator.clipboard?.writeText(fullHash.current).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };

  const statusKey = `source.state.${status}` as const;
  // A live session the server no longer has: the source stops in error, and the bar says why.
  const gone = status === "error" && session?.source.kind === "live" && (session.source as LiveSource).gone;
  const StatusIcon = status === "error" ? CriticalIcon : status === "playing" ? GoodIcon : status === "connecting" ? WarningIcon : PauseIcon;

  return (
    <header className="ml-bars" data-testid="topbar">
      <div className="ml-topbar">
        <span className="ml-topbar__brand">
          <BrandMark />
          <span>{t("app.title")}</span>
        </span>
        <ScreenNav />
        <span className="ml-topbar__spacer" />
        <span ref={paintRef} className="ml-topbar__perf" title={t("perf.help")} data-testid="perf" />
        <AlertBell />
        <div role="group" aria-label={t("app.language")} className="ml-lang" data-testid="language">
          {LANGS.map((code: Lang) => (
            <button key={code} type="button" className="ml-lang__item" aria-pressed={code === lang} onClick={() => setLang(code)}>
              {code.toUpperCase()}
            </button>
          ))}
        </div>
        <HelpMenu />
        <button type="button" className="ml-bar-btn" title={t("topbar.glossaryTitle")} onClick={() => useUi.getState().requestGlossary()} data-testid="topbar-glossary">
          <BookIcon size={14} />
          {t("topbar.glossary")}
        </button>
      </div>
      <div ref={sessionRef} className="ml-sessionbar">
        <SourcePicker />
        <ExperimentalBadge />
        <DoubleBadge />
        <div role="group" aria-label={t("transport.label")} className="ml-transport">
          <button
            type="button"
            className="ml-transport__btn ml-transport__btn--first"
            aria-label={t("transport.pause")}
            title={t("transport.pauseTitle")}
            aria-pressed={paused}
            disabled={!playing || !capabilities.pause}
            onClick={pause}
            data-testid="transport-pause"
          >
            <PauseIcon />
          </button>
          <button
            type="button"
            className={`ml-transport__btn${paused ? "" : " ml-transport__btn--last-play"}`}
            aria-label={t("transport.play")}
            title={t("transport.playTitle")}
            aria-pressed={playing}
            disabled={playing || !capabilities.pause || status === "connecting" || status === "error"}
            onClick={play}
            data-testid="transport-play"
          >
            <PlayIcon />
          </button>
          <button
            type="button"
            className={`ml-transport__btn ml-transport__btn--last${paused ? " ml-transport__btn--step" : ""}`}
            aria-label={t("transport.step")}
            title={paused ? t("transport.stepTitle") : t("transport.stepDisabled")}
            disabled={!paused || !capabilities.step}
            onClick={() => step(1)}
            data-testid="transport-step"
          >
            <StepIcon />
            {paused && <span>{t("transport.stepLabel")}</span>}
          </button>
          <span className="ml-transport__speed">
            <Select<number> label={t("transport.speed")} value={speed} options={speeds} onChange={setSpeed} testId="transport-speed" size="bar" />
          </span>
        </div>
        {kind === "recording" && (
          <input
            ref={seekRef}
            className="ml-sessionbar__seek"
            type="range"
            step={0.1}
            aria-label={t("transport.seek")}
            title={t("transport.seek")}
            onPointerDown={() => (seeking.current = true)}
            onPointerUp={() => (seeking.current = false)}
            onChange={(event) => seek(Number(event.target.value) * 1e9)}
            data-testid="transport-seek"
          />
        )}
        <span className={`ml-clock${paused ? " ml-clock--paused" : ""}`} title={t("transport.clock")} data-testid="clock-box">
          {paused ? (
            <>
              <PauseIcon size={11} className="ml-clock__icon" />
              <span className="ml-clock__paused">{t("transport.paused")}</span>
            </>
          ) : (
            <span className="ml-caps" data-collapse="5">
              {t("transport.clock")}
            </span>
          )}
          <span ref={clockRef} className="ml-clock__time" data-testid="clock">
            {fmt.clock(store?.timeNs ?? 0, 1)}
          </span>
        </span>
        <InstantChip />
        <span ref={progressRef} className="ml-sessionbar__progress" data-testid="progress" hidden />
        <span className="ml-hash" title={t("hash.help")}>
          <span className="ml-caps" data-collapse="4">
            {t("hash.label")}
          </span>
          <span ref={hashRef} className="ml-hash__value" data-testid="hash">
            –
          </span>
          <button type="button" className="ml-icon-btn" aria-label={copied ? t("hash.copied") : t("hash.copy")} title={copied ? t("hash.copied") : t("hash.copy")} onClick={copyHash} data-testid="hash-copy">
            <CopyIcon />
          </button>
        </span>
        <VerifyBadge />
        <MarketPhaseBadge />
        <span ref={stateRef} className={`ml-source-state ml-source-state--${status}`} title={t("transport.achievedHelp")} data-testid="source-status">
          <StatusIcon size={13} className="ml-source-state__icon" />
          <span className="ml-source-state__text" data-testid="source-status-text">
            {gone ? t("source.gone") : t(statusKey)}
          </span>
          <span hidden>
            <span className="ml-source-state__sep">·</span>
            <span ref={achievedRef} className="ml-strong" />
          </span>
          <span hidden>
            <span className="ml-source-state__sep">· {t("transport.lagLabel")}</span>
            <span ref={lagRef} className="ml-strong" />
          </span>
        </span>
        <button
          type="button"
          className={`ml-record${recorder ? " ml-record--on" : ""}${recorder && paused ? " ml-record--paused" : ""}`}
          aria-label={recorder ? t("record.stop") : t("record.start")}
          title={recorder ? t("record.stop") : t("record.start")}
          disabled={!hello || kind === "recording"}
          onClick={() => void toggleRecording()}
          data-testid="record"
        >
          <span className="ml-record__dot" />
          <span>{recorder ? (paused ? t("record.pausedLabel") : t("record.activeLabel")) : t("record.label")}</span>
          <span ref={recordRef} className="ml-strong" data-testid="record-time" />
        </button>
        <span className="ml-topbar__spacer" />
        <LayoutPicker />
      </div>
    </header>
  );
}

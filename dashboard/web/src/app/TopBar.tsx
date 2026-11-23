// The bars common to every screen. The first says where we are (screen, language, cost of painting); the
// second drives the session: its source, the transport, the simulated clock, the hash, the state of the
// source (achieved speed and lag), the recorder and the layout of the screen.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { scheduler } from "../core/render/scheduler";
import type { RecordingSource } from "../core/recording/recordingSource";
import type { LiveSource } from "../core/sources/liveSource";
import { LANGS, useI18n, type Lang } from "../i18n";
import { Button, Field, PauseIcon, PlayIcon, Segmented, Select } from "../ui";
import { useLayoutChoice } from "../workspace/layoutChoice";
import { MARKET_LAYOUTS, type MarketLayoutId } from "../workspace/layouts";
import { useAlertLog } from "../alerts/store";
import { useApp } from "./appState";
import { useUi } from "./uiState";
import { SourcePicker } from "./SourcePicker";
import { sortedSpeeds } from "./speeds";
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

const StepIcon = (): ReactElement => (
  <svg viewBox="0 0 10 10" aria-hidden="true" focusable="false">
    <path d="M1.5 1 L7 5 L1.5 9 Z M7.4 1 H9 V9 H7.4 Z" />
  </svg>
);

const RecordIcon = (): ReactElement => (
  <svg viewBox="0 0 10 10" aria-hidden="true" focusable="false">
    <circle cx="5" cy="5" r="3.6" />
  </svg>
);

const BellIcon = (): ReactElement => (
  <svg viewBox="0 0 10 10" aria-hidden="true" focusable="false">
    <path d="M5 0.8 C3.2 0.8 2.2 2.1 2.2 3.8 V6 L1.2 7.4 H8.8 L7.8 6 V3.8 C7.8 2.1 6.8 0.8 5 0.8 Z M3.8 8.2 H6.2 C6.2 8.9 5.7 9.4 5 9.4 C4.3 9.4 3.8 8.9 3.8 8.2 Z" />
  </svg>
);

/** The alert bell: how many alerts that notify have not been seen; a click opens the alerts panel. */
function AlertBell(): ReactElement {
  const { t, fmt } = useI18n();
  const unread = useAlertLog((state) => state.unread);
  const open = (): void => {
    useAlertLog.getState().markRead();
    useUi.getState().showPanel("alerts");
  };
  return (
    <Button
      label={unread > 0 ? t("bell.unread", { n: fmt.integer(unread) }) : t("bell.none")}
      icon={<BellIcon />}
      pressed={unread > 0}
      onClick={open}
      testId="alert-bell"
    >
      {unread > 0 ? fmt.integer(unread) : undefined}
    </Button>
  );
}

const CopyIcon = (): ReactElement => (
  <svg viewBox="0 0 10 10" aria-hidden="true" focusable="false">
    <path d="M3 0.8 H9.2 V7 H7.8 V2.2 H3 Z M0.8 3 H7 V9.2 H0.8 Z M2.2 4.4 V7.8 H5.6 V4.4 Z" fillRule="evenodd" />
  </svg>
);

export function TopBar(): ReactElement {
  const { t, fmt, lang, setLang } = useI18n();
  const { session, store, hello, kind, status, speed, capabilities, recorder } = useApp();
  const { play, pause, step, setSpeed, seek, startRecording, stopRecording } = useApp();
  const layout = useLayoutChoice((state) => state.market);
  const setLayout = useLayoutChoice((state) => state.setMarket);
  const [copied, setCopied] = useState(false);
  const clockRef = useRef<HTMLSpanElement>(null);
  const paintRef = useRef<HTMLSpanElement>(null);
  const feedRef = useRef<HTMLSpanElement>(null);
  const hashRef = useRef<HTMLSpanElement>(null);
  const achievedRef = useRef<HTMLSpanElement>(null);
  const progressRef = useRef<HTMLSpanElement>(null);
  const recordRef = useRef<HTMLSpanElement>(null);
  const seekRef = useRef<HTMLInputElement>(null);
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
        else if (store && hello && hello.session.warmup_ns > 0 && store.timeNs < hello.session.warmup_ns) {
          progress = t("progress.warmup", { pct: percent(store.timeNs / hello.session.warmup_ns) });
        }
        write(progressRef.current, progress);
        if (progressRef.current) progressRef.current.hidden = progress === "";

        if (seekRef.current && !seeking.current && session?.source.kind === "recording") {
          const recording = session.source as RecordingSource;
          seekRef.current.min = String(recording.startNs / 1e9);
          seekRef.current.max = String((recording.startNs + recording.durationNs) / 1e9);
          seekRef.current.value = String((store?.timeNs ?? 0) / 1e9);
        }

        // The achieved speed only means something while the session plays on its own: paused, stepping or
        // filling in history, the baseline follows the clock and the readout is hidden.
        const pacing = useApp.getState().status === "playing" && backfill === null && live?.materialising == null;
        const simNow = store?.timeNs ?? 0;
        if (!pacing) {
          speedAt = now;
          speedSimNs = simNow;
          achieved = Number.NaN;
          write(achievedRef.current, "");
        } else if (now - speedAt >= 1000) {
          const measured = (simNow - speedSimNs) / 1e9 / ((now - speedAt) / 1000);
          achieved = Number.isNaN(achieved) || measured < 0 ? measured : achieved + (measured - achieved) * 0.5;
          speedAt = now;
          speedSimNs = simNow;
          const lag = store?.slow?.perf?.lag_ms;
          const parts = [t("transport.achieved", { x: fmt.fixed(Math.max(0, achieved), 2) })];
          if (lag !== undefined && session?.source.kind !== "recording") parts.push(t("transport.lag", { ms: fmt.fixed(lag, 0) }));
          write(achievedRef.current, parts.join(" · "));
        }

        smoothed += (scheduler.lastTotalMs - smoothed) * 0.1;
        if (now - lastAt >= 1000 && session) {
          const seconds = (now - lastAt) / 1000;
          const rate = (session.totals.messages - lastMessages) / seconds;
          lastMessages = session.totals.messages;
          lastAt = now;
          write(paintRef.current, t("perf.frame", { ms: fmt.fixed(smoothed, 1) }));
          write(feedRef.current, t("perf.feed", { rate: fmt.fixed(rate, 0) }));
          const started = useApp.getState().recorder?.startedAt;
          write(recordRef.current, started ? t("record.active", { time: fmt.clock((Date.now() - started) * 1e6, 0) }) : "");
        }
        return false;
      },
    });
  }, [session, store, hello, t, fmt]);

  const speeds = sortedSpeeds(capabilities.speeds).map((x) => ({
    value: x,
    label: x === 0 ? t("transport.speedMax") : t("transport.speedValue", { x: fmt.compact(x) }),
  }));
  const languages = LANGS.map((code) => ({ value: code, label: code.toUpperCase() }));
  const layouts = [...MARKET_LAYOUTS].map(([id, entry]) => ({ value: id, label: t(entry.label) }));
  const playing = status === "playing";
  const statusKey = `source.status.${status}` as const;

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

  return (
    <header className="ml-bars" data-testid="topbar">
      <div className="ml-topbar">
        <span className="ml-topbar__brand">{t("app.title")}</span>
        <span className="ml-topbar__screen">{t("app.screen.market")}</span>
        <span className="ml-topbar__spacer" />
        <span className="ml-topbar__perf" title={t("perf.help")}>
          <span ref={feedRef} />
          <span ref={paintRef} />
        </span>
        <AlertBell />
        <Segmented<Lang> label={t("app.language")} value={lang} options={languages} onChange={setLang} testId="language" />
      </div>
      <div className="ml-sessionbar">
        <SourcePicker />
        <div className="ml-sessionbar__transport">
          <Button label={t("transport.pause")} icon={<PauseIcon />} pressed={status === "paused"} disabled={!playing || !capabilities.pause} onClick={pause} testId="transport-pause" />
          <Button label={t("transport.play")} icon={<PlayIcon />} pressed={playing} disabled={playing || !capabilities.pause || status === "connecting" || status === "error"} onClick={play} testId="transport-play" />
          <Button label={t("transport.step")} icon={<StepIcon />} disabled={status !== "paused" || !capabilities.step} onClick={() => step(1)} testId="transport-step" />
          <Select<number> label={t("transport.speed")} value={speed} options={speeds} onChange={setSpeed} testId="transport-speed" />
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
        <span className={`ml-sessionbar__clock${status === "paused" ? " ml-sessionbar__clock--paused" : ""}`} title={t("transport.clock")}>
          <span className="ml-sessionbar__label">{t("transport.clock")}</span>
          <span ref={clockRef} className="ml-sessionbar__time" data-testid="clock">
            {fmt.clock(store?.timeNs ?? 0, 1)}
          </span>
        </span>
        <span ref={progressRef} className="ml-sessionbar__progress" data-testid="progress" hidden />
        <span className="ml-sessionbar__hash" title={t("hash.help")}>
          <span className="ml-sessionbar__label">{t("hash.label")}</span>
          <span ref={hashRef} className="ml-sessionbar__mono" data-testid="hash">
            –
          </span>
          <Button label={copied ? t("hash.copied") : t("hash.copy")} icon={<CopyIcon />} onClick={copyHash} testId="hash-copy" />
        </span>
        <span className={`ml-sessionbar__status ml-sessionbar__status--${status}`} title={t("transport.achievedHelp")} data-testid="source-status">
          <span className="ml-sessionbar__dot" />
          <span>{t(statusKey)}</span>
          <span ref={achievedRef} className="ml-sessionbar__muted" />
        </span>
        <span className="ml-sessionbar__record">
          <Button
            label={recorder ? t("record.stop") : t("record.start")}
            icon={<RecordIcon />}
            pressed={recorder !== null}
            disabled={!hello || kind === "recording"}
            onClick={() => void toggleRecording()}
            testId="record"
          >
            {t("record.label")}
          </Button>
          <span ref={recordRef} className="ml-sessionbar__muted" data-testid="record-time" />
        </span>
        <span className="ml-topbar__spacer" />
        <Field label={t("layout.label")}>
          <Select<MarketLayoutId> label={t("layout.label")} value={layout} options={layouts} onChange={setLayout} testId="layout" />
        </Field>
      </div>
    </header>
  );
}

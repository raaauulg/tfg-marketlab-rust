// The bar common to every screen: where we are, what feeds the screen, the transport and the clock.

import { useEffect, useRef, type ReactElement } from "react";
import { scheduler } from "../core/render/scheduler";
import { LANGS, useI18n, type Lang } from "../i18n";
import { Button, Field, PauseIcon, PlayIcon, Segmented, Select } from "../ui";
import { useApp } from "./appState";
import "./topbar.css";

export function TopBar(): ReactElement {
  const { t, fmt, lang, setLang } = useI18n();
  const { session, store, status, speed, play, pause, setSpeed } = useApp();
  const clockRef = useRef<HTMLSpanElement>(null);
  const paintRef = useRef<HTMLSpanElement>(null);
  const feedRef = useRef<HTMLSpanElement>(null);

  // The clock and the two performance figures change many times per second: they are written straight
  // into the page from the animation loop instead of going through React.
  useEffect(() => {
    let lastMessages = session?.totals.messages ?? 0;
    let lastAt = performance.now();
    let rate = 0;
    let smoothed = 0;
    return scheduler.add({
      id: "chrome",
      frame(now) {
        if (clockRef.current && store) {
          const text = fmt.clock(store.timeNs, 1);
          if (clockRef.current.textContent !== text) clockRef.current.textContent = text;
        }
        smoothed += (scheduler.lastTotalMs - smoothed) * 0.1;
        if (now - lastAt >= 1000 && session) {
          rate = ((session.totals.messages - lastMessages) * 1000) / (now - lastAt);
          lastMessages = session.totals.messages;
          lastAt = now;
          if (paintRef.current) paintRef.current.textContent = t("perf.frame", { ms: fmt.fixed(smoothed, 1) });
          if (feedRef.current) feedRef.current.textContent = t("perf.feed", { rate: fmt.fixed(rate, 0) });
        }
        return false;
      },
    });
  }, [session, store, t, fmt]);

  const source = session?.source;
  const kind = source?.kind === "live" ? "source.live" : source?.kind === "recording" ? "source.recording" : "source.synthetic";
  const seed = session?.hello?.session.spec.seed;
  const speeds = (source?.capabilities.speeds ?? [1]).map((x) => ({ value: x, label: t("transport.speedValue", { x }) }));
  const languages = LANGS.map((code) => ({ value: code, label: code.toUpperCase() }));
  const playing = status === "playing";

  return (
    <header className="ml-topbar" data-testid="topbar">
      <span className="ml-topbar__brand">{t("app.title")}</span>
      <span className="ml-topbar__screen">{t("app.screen.market")}</span>
      <span className="ml-topbar__divider" />
      <span className="ml-topbar__group">
        {store && <strong>{store.feed.symbol}</strong>}
        <span>{t(kind)}</span>
        {seed !== undefined && <span>{t("source.seed", { seed })}</span>}
        {store && <span>{t("transport.quantum", { ms: fmt.compact(store.quantumNs / 1e6) })}</span>}
      </span>
      <span className="ml-topbar__divider" />
      <div className="ml-topbar__transport">
        <Button label={t("transport.pause")} icon={<PauseIcon />} pressed={status === "paused"} disabled={!playing} onClick={pause} testId="transport-pause" />
        <Button label={t("transport.play")} icon={<PlayIcon />} pressed={playing} disabled={playing || status === "finished"} onClick={play} testId="transport-play" />
        <Field label={t("transport.speed")}>
          <Select<number> label={t("transport.speed")} value={speed} options={speeds} onChange={setSpeed} testId="transport-speed" />
        </Field>
      </div>
      <span className="ml-topbar__clock" title={t("transport.clock")}>
        <span className="ml-topbar__clock-label">{t("transport.clock")}</span>
        <span ref={clockRef} data-testid="clock">
          {fmt.clock(store?.timeNs ?? 0, 1)}
        </span>
      </span>
      <span className={`ml-topbar__status ml-topbar__status--${status}`}>
        <span className="ml-topbar__dot" />
        {t(`source.status.${status}`)}
      </span>
      <span className="ml-topbar__spacer" />
      <span className="ml-topbar__perf" title={t("perf.help")}>
        <span ref={feedRef} />
        <span ref={paintRef} />
      </span>
      <Field label={t("app.language")}>
        <Segmented<Lang> label={t("app.language")} value={lang} options={languages} onChange={setLang} testId="language" />
      </Field>
    </header>
  );
}

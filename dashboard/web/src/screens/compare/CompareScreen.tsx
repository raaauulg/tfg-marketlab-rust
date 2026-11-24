// «Real frente a simulado»: the real tape of a window and the v1.0 model of that window, driven by the same real
// perpetual, side by side on one clock (protocol §6). A bar to choose the window, the span and the seed, two
// columns (heat map with trades, ladder, price with the mid and the perpetual at the level of the spot, tape) and
// the comparison of the span below them, computed in the page over what has been played.

import { useEffect, useMemo, useReducer, useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { seedsOf } from "../../core/api";
import type { FeedStore } from "../../core/store";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { usePanelHelpContent } from "../../panels/shared/PanelFrame";
import { useRenderer } from "../../panels/shared/useRenderer";
import { Button, HelpButton, Select, WarningIcon, InfoIcon, CriticalIcon } from "../../ui";
import { useCompare, type CompareFailure } from "./compareState";
import { MEASURE_COLUMNS, MEASURE_IDS, ratioPosition, type MeasureId, type MeasureResult } from "./measures";
import { HeatPane, PricePane, type PaneInputs } from "./panes";
import { durationLabel, measureText, measureUnit, quantityText, splitPrice, windowLabel } from "./present";
import { compareRuntime } from "./runtime";
import { bandReach, clipIntervals, clockOf, sessionChoice, spanKey, spanOptions, totalLength } from "./spans";
import type { ColumnKind } from "./view";
import "./compare.css";

/** Rows of each side of the ladder, and the longest jump of the jump buttons, in seconds. */
const LADDER_ROWS = 7;
const JUMP_S = 30;
/** Rows of the tape kept in the page. */
const TAPE_ROWS = 48;
/** Height of a row of the tape, in CSS pixels (the approved design). */
const TAPE_ROW_PX = 15;

/** Re-renders the component every `ms` milliseconds. */
function useTick(ms: number): number {
  const [tick, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const id = setInterval(bump, ms);
    return () => clearInterval(id);
  }, [ms]);
  return tick;
}

/** Under `?e2e=1`, the runtime of the screen is reachable from the tests. */
if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("e2e") === "1") {
  (window as unknown as { __mlCompare?: unknown }).__mlCompare = compareRuntime;
}

export function CompareScreen(): ReactElement {
  const t = useI18n((state) => state.t);
  useTick(400);
  const session = useApp((state) => state.session);
  const hello = useApp((state) => state.hello);
  const status = useApp((state) => state.status);
  const appError = useApp((state) => state.error);
  const kind = useApp((state) => state.kind);
  const compare = useCompare();

  useEffect(() => {
    if (!compare.meta && !compare.metaError) void compare.loadMeta();
    // Loaded once per visit; `loadMeta` keeps the choice already made.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  compareRuntime.follow(session, hello);
  const runtime = compareRuntime;
  const active = runtime.compare !== null && runtime.session === session;
  const running = sessionChoice(active ? hello : null);
  useEffect(() => {
    if (running) useCompare.getState().adopt(running);
  }, [running?.preset, running?.seed, running?.span.fromS, running?.span.toS]);
  useEffect(() => {
    runtime.view.setSynced(compare.synced);
  }, [compare.synced, runtime]);

  const warm = active ? runtime.warmup() : null;
  const endQ = runtime.view.endQ();
  const chosen = compare.windows.find((w) => w.id === compare.preset) ?? null;

  let body: ReactElement;
  if (compare.metaError) body = <Failure failure={{ kind: "noServer", reason: compare.metaError }} onRetry={() => void compare.loadMeta()} />;
  else if (!compare.meta) body = <Message testId="compare-loading">{t("compare.loadingMeta")}</Message>;
  else if (compare.windows.length === 0) body = <Message testId="compare-no-windows">{t("compare.noWindows")}</Message>;
  else if (compare.phase === "creating") body = <Message testId="compare-creating" busy>{t("compare.creating")}</Message>;
  else if (compare.phase === "failed" && compare.failure) body = <Failure failure={compare.failure} onRetry={() => void compare.open()} />;
  else if (chosen && !chosen.compare.available && !active) body = <Unavailable reason={chosen.compare.missing ?? ""} />;
  else if (active && status === "error") body = <Failure failure={{ kind: "server", reason: appError ?? "" }} session onRetry={() => void compare.open()} />;
  else if (active && warm) body = <Warming progress={warm.progress} etaS={warm.etaS} fromNs={runtime.compare!.fromNs} />;
  else if (active && endQ <= 0) body = <Message testId="compare-waiting" busy>{t("compare.waiting")}</Message>;
  else if (active) body = <Comparison finished={status === "finished"} />;
  else body = <Start source={t(kind === "live" ? "source.live" : kind === "recording" ? "source.recording" : "source.synthetic")} onOpen={() => void compare.open()} />;

  return (
    <main className="ml-compare" data-testid="screen-real-simulado" data-phase={compare.phase}>
      <WindowBar active={active} warming={warm !== null} finished={status === "finished"} />
      {body}
    </main>
  );
}

/* ---------- the bar of the window ---------- */

function WindowBar({ active, warming, finished }: { active: boolean; warming: boolean; finished: boolean }): ReactElement {
  const { t, fmt } = useI18n();
  const compare = useCompare();
  const runtime = compareRuntime;
  const capabilities = useApp((state) => state.capabilities);
  const chosen = compare.windows.find((w) => w.id === compare.preset) ?? null;
  const reopen = (apply: () => void) => {
    apply();
    if (active) void useCompare.getState().open();
  };
  const windowOptions = compare.windows.map((w) => ({
    value: w.id,
    label: w.compare.available ? windowLabel(w.window ?? null, t) : t("compare.window.unavailable", { label: windowLabel(w.window ?? null, t) }),
  }));
  if (compare.preset && !compare.windows.some((w) => w.id === compare.preset)) windowOptions.push({ value: compare.preset, label: compare.preset });
  const spans = chosen ? spanOptions(chosen.compare) : [];
  const span = compare.span;
  if (span && !spans.some((s) => spanKey(s) === spanKey(span))) spans.unshift(span);
  const seeds = seedsOf(chosen);
  if (compare.seed !== null && !seeds.some((s) => s.seed === compare.seed)) seeds.push({ seed: compare.seed, role: "other" });
  const state = !chosen?.compare.available && !active
    ? null
    : active
      ? warming
        ? t("compare.window.state.warming")
        : finished
          ? t("compare.window.state.finished")
          : compare.cached?.sim
            ? `${t("compare.window.state.active")} · ${t("compare.window.state.cached")}`
            : t("compare.window.state.active")
      : t("compare.window.state.closed");
  const busy = compare.phase === "creating";
  const canJump = active && !warming && capabilities.seek && runtime.compare !== null;
  const jump = (target: (nowNs: number, from: number, to: number) => number) => {
    const c = runtime.compare;
    const store = runtime.sim ?? runtime.real;
    if (!c || !store) return;
    const nowNs = Math.max(c.fromNs, runtime.view.endQ() * store.quantumNs);
    const tNs = Math.min(c.toNs - c.gridNs / 2, Math.max(c.fromNs, target(nowNs, c.fromNs, c.toNs)));
    useApp.getState().seek(tNs);
  };
  const invalid = active && runtime.compare ? clipIntervals(runtime.invalid(), runtime.compare.fromNs, runtime.compare.toNs) : null;

  return (
    <div className="ml-compare-bar" data-testid="compare-bar">
      <span className="ml-compare-bar__field" data-testid="compare-window">
        <Select
          label={t("compare.bar.window")}
          prefix={t("compare.bar.window")}
          value={compare.preset ?? ""}
          options={windowOptions}
          size="bar"
          testId="compare-window-select"
          onChange={(value) => reopen(() => compare.chooseWindow(String(value)))}
        />
        {state && <span className="ml-compare-bar__state">· {state}</span>}
      </span>
      <Select
        label={t("compare.bar.span")}
        prefix={t("compare.bar.span")}
        value={span ? spanKey(span) : ""}
        options={spans.map((s) => ({ value: spanKey(s), label: t("compare.span.option", { from: clockOf(s.fromS), to: clockOf(s.toS) }) }))}
        size="bar"
        testId="compare-span-select"
        onChange={(value) => {
          const next = spans.find((s) => spanKey(s) === value);
          if (next) reopen(() => compare.chooseSpan(next));
        }}
      />
      <Select
        label={t("compare.bar.seed")}
        prefix={t("compare.bar.seed")}
        value={compare.seed ?? 0}
        options={seeds.map((s) => ({ value: s.seed, label: t(s.role === "reference" ? "compare.seed.reference" : "compare.seed.other", { seed: String(s.seed) }) }))}
        size="bar"
        testId="compare-seed-select"
        onChange={(value) => reopen(() => compare.chooseSeed(Number(value)))}
      />
      <span className="ml-compare-bar__divider" aria-hidden="true" />
      <Button
        label={t("compare.sync")}
        title={`${t("compare.sync")}: ${t(compare.synced ? "compare.sync.on" : "compare.sync.off")}`}
        size="bar"
        pressed={compare.synced}
        onClick={() => compare.setSynced(!compare.synced)}
        testId="compare-sync"
        icon={<SyncIcon />}
      >
        {t("compare.sync")}
      </Button>
      <span className="ml-compare-bar__note">{t(compare.synced ? "compare.sync.on" : "compare.sync.off")}</span>
      <span className="ml-compare-bar__divider" aria-hidden="true" />
      <span className="ml-compare-bar__jumps" role="group" aria-label={t("compare.jump.group")}>
        <Button label={t("compare.jump.startLabel")} size="bar" disabled={!canJump || busy} onClick={() => jump((_now, from) => from)} testId="compare-jump-start">
          {t("compare.jump.start")}
        </Button>
        <Button label={t("compare.jump.backLabel")} size="bar" disabled={!canJump || busy} onClick={() => jump((now) => now - JUMP_S * 1e9)} testId="compare-jump-back">
          {t("compare.jump.back")}
        </Button>
        <Button label={t("compare.jump.forwardLabel")} size="bar" disabled={!canJump || busy} onClick={() => jump((now) => now + JUMP_S * 1e9)} testId="compare-jump-forward">
          {t("compare.jump.forward")}
        </Button>
      </span>
      <span className="ml-compare-bar__grow" />
      {invalid && (
        <span className="ml-compare-bar__notice" data-testid="compare-invalid-notice" data-invalid-s={String(totalLength(invalid) / 1e9)}>
          {invalid.length > 0 ? (
            <>
              <span className="ml-compare-hatch" aria-hidden="true" />
              <span className="ml-compare-bar__long">{t("compare.invalid.notice", { duration: durationLabel(totalLength(invalid) / 1e9, t, fmt) })}</span>
              <span className="ml-compare-bar__short">{t("compare.invalid.short", { duration: durationLabel(totalLength(invalid) / 1e9, t, fmt) })}</span>
            </>
          ) : (
            <>
              <span className="ml-compare-bar__long">{t("compare.invalid.none")}</span>
              <span className="ml-compare-bar__short">{t("compare.invalid.noneShort")}</span>
            </>
          )}
        </span>
      )}
    </div>
  );
}

function SyncIcon(): ReactElement {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="ml-compare-bar__sync-icon">
      <path d="M2.5 5.5h9l-2.5-2.5M13.5 10.5h-9l2.5 2.5" />
    </svg>
  );
}

/* ---------- the states without columns ---------- */

function Message({ children, testId, busy }: { children: ReactElement | string; testId: string; busy?: boolean }): ReactElement {
  return (
    <div className="ml-compare-state" data-testid={testId}>
      <div className="ml-compare-card">
        <p className="ml-compare-card__text">
          {busy && <span className="ml-compare-spinner" aria-hidden="true" />}
          {children}
        </p>
      </div>
    </div>
  );
}

function Start({ source, onOpen }: { source: string; onOpen(): void }): ReactElement {
  const t = useI18n((state) => state.t);
  return (
    <div className="ml-compare-state" data-testid="compare-start">
      <div className="ml-compare-card">
        <h1 className="ml-compare-card__title">{t("compare.start.title")}</h1>
        <p className="ml-compare-card__text">{t("compare.start.text")}</p>
        <p className="ml-compare-card__note">
          <InfoIcon size={12} /> {t("compare.start.first")}
        </p>
        <p className="ml-compare-card__note">{t("compare.start.replaces", { source })}</p>
        <div className="ml-compare-card__actions">
          <Button label={t("compare.start.button")} size="bar" variant="primary" onClick={onOpen} testId="compare-open">
            {t("compare.start.button")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function Unavailable({ reason }: { reason: string }): ReactElement {
  const t = useI18n((state) => state.t);
  return (
    <div className="ml-compare-state" data-testid="compare-unavailable">
      <div className="ml-compare-card">
        <p className="ml-compare-card__text">
          <WarningIcon size={13} className="ml-compare-card__warning" /> {t("compare.unavailable", { reason })}
        </p>
      </div>
    </div>
  );
}

function Failure({ failure, onRetry, session }: { failure: CompareFailure; onRetry(): void; session?: boolean }): ReactElement {
  const t = useI18n((state) => state.t);
  const tokenText = (token: string) => windowLabel(token, t);
  const text =
    failure.kind === "noServer"
      ? t("compare.error.noServer")
      : failure.kind === "sealed"
        ? t("compare.error.sealed", { window: tokenText(failure.window) })
        : failure.kind === "unknown"
          ? t("compare.error.unknown", { window: tokenText(failure.window) })
          : failure.kind === "busy"
            ? t("compare.error.busy")
            : session
            ? t("compare.error.session", { reason: failure.reason })
            : t("compare.error.server", { reason: failure.reason });
  return (
    <div className="ml-compare-state" data-testid="compare-failure" data-kind={failure.kind}>
      <div className="ml-compare-card">
        <h1 className="ml-compare-card__title">
          <CriticalIcon size={14} className="ml-compare-card__critical" /> {t("compare.error.title")}
        </h1>
        <p className="ml-compare-card__text">{text}</p>
        {failure.kind !== "server" && failure.reason && <p className="ml-compare-card__detail">{t("compare.error.server", { reason: failure.reason })}</p>}
        <div className="ml-compare-card__actions">
          {failure.kind === "busy" && (
            <Button label={t("compare.error.closeOthers")} size="bar" variant="primary" onClick={() => void useCompare.getState().open(true)} testId="compare-close-others">
              {t("compare.error.closeOthers")}
            </Button>
          )}
          {failure.kind !== "sealed" && failure.kind !== "unknown" && (
            <Button label={t("compare.error.retry")} size="bar" onClick={onRetry} testId="compare-retry">
              {t("compare.error.retry")}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function Warming({ progress, etaS, fromNs }: { progress: number; etaS: number; fromNs: number }): ReactElement {
  const { t, fmt } = useI18n();
  const pct = Math.max(0, Math.min(1, progress));
  return (
    <div className="ml-compare-state" data-testid="compare-warming" data-progress={pct.toFixed(3)}>
      <div className="ml-compare-card">
        <h1 className="ml-compare-card__title">
          <span className="ml-compare-spinner" aria-hidden="true" />
          {t("compare.warming.title")}
        </h1>
        <p className="ml-compare-card__text">
          {t("compare.warming.text", { from: clockOf(fromNs / 1e9), at: clockOf((pct * fromNs) / 1e9), pct: fmt.integer(Math.floor(pct * 100)) })}
        </p>
        <div className="ml-compare-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(pct * 100)}>
          <span className="ml-compare-progress__bar" style={{ width: `${(pct * 100).toFixed(1)}%` }} />
        </div>
        <p className="ml-compare-card__note">{Number.isFinite(etaS) ? t("compare.warming.eta", { eta: durationLabel(etaS, t, fmt) }) : t("compare.warming.etaUnknown")}</p>
        <p className="ml-compare-card__note">{t("compare.start.first")}</p>
      </div>
    </div>
  );
}

/* ---------- the comparison ---------- */

function Comparison({ finished }: { finished: boolean }): ReactElement {
  const { t } = useI18n();
  const tableOpen = useCompare((state) => state.tableOpen);
  const runtime = compareRuntime;
  return (
    <div className={`ml-compare-main${tableOpen ? " ml-compare-main--table" : ""}`} data-testid="compare-main">
      {finished && runtime.compare && (
        <div className="ml-compare-finished" data-testid="compare-finished">
          <InfoIcon size={12} />
          <span>{t("compare.finished", { to: clockOf(runtime.compare.toNs / 1e9) })}</span>
          <Button label={t("compare.finished.restart")} size="panel" onClick={() => useApp.getState().seek(runtime.compare!.fromNs)} testId="compare-restart">
            {t("compare.finished.restart")}
          </Button>
        </div>
      )}
      <Column kind="real" />
      <Column kind="sim" />
      <Measures />
    </div>
  );
}

function Column({ kind }: { kind: ColumnKind }): ReactElement {
  const { t, fmt } = useI18n();
  const runtime = compareRuntime;
  const store = kind === "real" ? runtime.real : runtime.sim;
  const title = t(kind === "real" ? "compare.col.real" : "compare.col.sim");
  const help = usePanelHelpContent(kind === "real" ? "compare-real" : "compare-sim", title);
  const [helpOpen, setHelpOpen] = useState(false);
  const inputs = useMemo<PaneInputs>(
    () => ({
      kind,
      view: runtime.view,
      store: () => (kind === "real" ? runtime.real : runtime.sim),
      invalid: () => runtime.invalid(),
      reach: () => (kind === "real" ? (bandReach(runtime.realInfo, runtime.real?.feed.price_base ?? 0)?.nearTicks ?? null) : null),
    }),
    [kind, runtime],
  );
  const heat = useRenderer((container) => new HeatPane(container, inputs, t, fmt), [inputs, t, fmt]);
  const price = useRenderer((container) => new PricePane(container, inputs, t, fmt), [inputs, t, fmt]);
  const touch = store?.touch;
  const mid = touch && touch.mid.length > 0 ? touch.mid.last() : Number.NaN;
  const spread = touch && touch.spread.length > 0 ? touch.spread.last() : Number.NaN;
  const seed = runtime.hello?.session.spec.seed;
  return (
    <section className="ml-compare-col" aria-label={title} data-testid={`compare-column-${kind}`} data-next-q={store?.nextQ ?? -1}>
      <header className="ml-compare-col__head">
        <h2 className="ml-compare-col__title">{title}</h2>
        <span className="ml-compare-col__badge">{t(kind === "real" ? "compare.badge.real" : "compare.badge.sim")}</span>
        <span className="ml-compare-col__sub">{kind === "real" ? t("compare.sub.real") : t("compare.sub.sim", { seed: String(seed ?? "") })}</span>
        <span className="ml-compare-grow" />
        <span className="ml-compare-col__touch" data-testid={`compare-touch-${kind}`}>
          {t("compare.col.mid")} <b>{store && mid === mid ? fmt.fixed((store.feed.price_base + mid) * store.feed.tick_size, 3) : "–"}</b> · {t("compare.col.spread")}{" "}
          <b>{spread === spread ? (spread === 1 ? t("compare.col.tick1") : t("compare.col.ticks", { n: fmt.integer(spread) })) : "–"}</b>
        </span>
        <HelpButton label={t(kind === "real" ? "compare.col.helpReal" : "compare.col.helpSim")} content={help} open={helpOpen} onOpenChange={setHelpOpen} />
      </header>
      <div className="ml-compare-col__body">
        <div className="ml-compare-pane ml-compare-pane--heat" ref={heat.containerRef} />
        <Ladder kind={kind} store={store} />
        <div className="ml-compare-pane ml-compare-pane--price" ref={price.containerRef}>
          <div className="ml-compare-legend" aria-hidden="true">
            <span className="ml-compare-legend__title">{t("compare.price.title")}</span>
            <span className="ml-compare-legend__item">
              <span className="ml-compare-legend__mid" />
              {t("compare.price.mid")}
            </span>
            <span className="ml-compare-legend__item">
              <span className="ml-compare-legend__perp" />
              {t("compare.price.perp")}
            </span>
          </div>
        </div>
        <Tape store={store} />
      </div>
    </section>
  );
}

function Ladder({ kind, store }: { kind: ColumnKind; store: FeedStore | null }): ReactElement {
  const { t, fmt } = useI18n();
  const reach = kind === "real" && store ? bandReach(compareRuntime.realInfo, store.feed.price_base) : null;
  const rows: Array<{ side: "ask" | "bid"; ticks: number; lots: number }> = [];
  let max = 0;
  if (store) {
    const asks = store.book.asks;
    const bids = store.book.bids;
    const askRows: typeof rows = [];
    for (let i = 0; i < Math.min(LADDER_ROWS, asks.length); i++) askRows.push({ side: "ask", ticks: asks.prices[i], lots: asks.qtys[i] });
    for (const row of askRows.reverse()) rows.push(row);
    for (let i = bids.length - 1; i >= Math.max(0, bids.length - LADDER_ROWS); i--) rows.push({ side: "bid", ticks: bids.prices[i], lots: bids.qtys[i] });
    for (const row of rows) max = Math.max(max, row.lots);
  }
  const note =
    kind === "real"
      ? reach
        ? t("compare.ladder.realNote", { near: fmt.integer(Math.round(reach.nearBp)), far: fmt.integer(Math.round(reach.farBp)) })
        : t("compare.ladder.realNoteFull")
      : t("compare.ladder.simNote");
  const priceOf = (ticks: number) => (store ? fmt.fixed((store.feed.price_base + ticks) * store.feed.tick_size, 2) : "");
  const lot = store?.feed.lot_size ?? 1;
  const asks = rows.filter((row) => row.side === "ask");
  const bids = rows.filter((row) => row.side === "bid");
  const row = (r: (typeof rows)[number], best: boolean) => {
    const [lead, tail] = splitPrice(priceOf(r.ticks));
    const width = `${Math.max(2, max > 0 ? (r.lots / max) * 100 : 0).toFixed(0)}%`;
    const qty = (
      <span className={`ml-compare-ladder__qty ml-compare-ladder__qty--${r.side}`}>
        <span className={`ml-compare-ladder__bar ml-compare-ladder__bar--${r.side}`} style={{ width }} />
        <span className="ml-compare-ladder__qty-text">{quantityText(r.lots * lot, fmt)}</span>
      </span>
    );
    return (
      <div
        key={`${r.side}${r.ticks}`}
        className="ml-compare-ladder__row"
        data-side={r.side}
        data-ticks={r.ticks}
        data-lots={r.lots}
        {...(best ? { "data-best": r.side } : {})}
      >
        {r.side === "bid" ? qty : <span />}
        <span className="ml-compare-ladder__price">
          <span className="ml-compare-muted">{lead}</span>
          {tail}
        </span>
        {r.side === "ask" ? qty : <span />}
      </div>
    );
  };
  return (
    <div className="ml-compare-ladder" data-testid={`compare-ladder-${kind}`}>
      <div className="ml-compare-ladder__head">
        <span className="ml-compare-ladder__head-bid">{t("compare.ladder.bid")}</span>
        <span className="ml-compare-ladder__head-price">{t("compare.ladder.price")}</span>
        <span>{t("compare.ladder.ask")}</span>
      </div>
      <div className="ml-compare-ladder__rows">
        {asks.map((r, i) => row(r, i === asks.length - 1))}
        <div className="ml-compare-ladder__note">{rows.length === 0 ? t("compare.ladder.empty") : note}</div>
        {bids.map((r, i) => row(r, i === 0))}
      </div>
    </div>
  );
}

/** How many rows of `rowPx` fit in an element (at least one), followed as it is resized. */
function useRowsThatFit(rowPx: number, most: number): [(element: HTMLDivElement | null) => void, number] {
  const [rows, setRows] = useState(1);
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!element) return;
    const fit = () => setRows(Math.max(1, Math.min(most, Math.floor(element.clientHeight / rowPx))));
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    fit();
    return () => observer.disconnect();
  }, [element, rowPx, most]);
  return [setElement, rows];
}

function Tape({ store }: { store: FeedStore | null }): ReactElement {
  const { t, fmt } = useI18n();
  const [rowsRef, fit] = useRowsThatFit(TAPE_ROW_PX, TAPE_ROWS);
  const out: ReactElement[] = [];
  if (store) {
    const trades = store.trades;
    const first = Math.max(trades.first, trades.count - fit);
    for (let seq = trades.count - 1; seq >= first; seq--) {
      const k = seq & trades.mask;
      const buy = trades.a[k] > 0;
      const [lead, tail] = splitPrice(fmt.fixed((store.feed.price_base + trades.p[k]) * store.feed.tick_size, 2));
      out.push(
        <div key={seq} className="ml-compare-tape__row">
          <span className="ml-compare-tape__time">{fmt.clock(trades.ts[k], 1).slice(3)}</span>
          <span className="ml-compare-tape__price">
            <span className="ml-compare-muted">{lead}</span>
            {tail}
          </span>
          <span className="ml-compare-tape__qty">{quantityText(trades.q[k] * store.feed.lot_size, fmt)}</span>
          <svg className={`ml-compare-tape__side ml-compare-tape__side--${buy ? "buy" : "sell"}`} width="8" height="8" viewBox="0 0 8 8" role="img" aria-label={t(buy ? "compare.tape.buy" : "compare.tape.sell")}>
            <path d={buy ? "M4 1.5L7 6.5H1Z" : "M4 6.5L7 1.5H1Z"} />
          </svg>
        </div>,
      );
    }
  }
  return (
    <div className="ml-compare-tape">
      <div className="ml-compare-tape__head">
        <span>{t("compare.tape.time")}</span>
        <span className="ml-compare-tape__price">{t("compare.tape.price")}</span>
        <span className="ml-compare-tape__qty">{store?.feed.base ?? ""}</span>
        <span />
      </div>
      <div className="ml-compare-tape__rows" ref={rowsRef}>
        {out.length > 0 ? out : <p className="ml-compare-tape__empty">{t("compare.tape.empty")}</p>}
      </div>
    </div>
  );
}

/* ---------- the measures of the span ---------- */

function Measures(): ReactElement {
  const { t, fmt } = useI18n();
  const runtime = compareRuntime;
  const tableOpen = useCompare((state) => state.tableOpen);
  const title = t("compare.measures.title");
  const help = usePanelHelpContent("compare-measures", title);
  const [helpOpen, setHelpOpen] = useState(false);
  const real = runtime.trackers?.real.measures.result() ?? null;
  const sim = runtime.trackers?.sim.measures.result() ?? null;
  const c = runtime.compare;
  const store = runtime.sim ?? runtime.real;
  const base = runtime.real?.feed.base ?? runtime.sim?.feed.base ?? "";
  // What the measures took: the quanta seen since the span opened (jumps leave out what they skip), and of them
  // those without a valid book.
  const seen = runtime.trackers?.real.measures;
  const quantumS = store ? store.quantumNs / 1e9 : 0;
  const playedS = seen ? (seen.validQuanta + seen.invalidQuanta) * quantumS : 0;
  const invalidS = seen ? seen.invalidQuanta * quantumS : 0;
  const sub = c
    ? t("compare.measures.sub", {
        span: t("compare.span.option", { from: clockOf(c.fromNs / 1e9), to: clockOf(c.toNs / 1e9) }),
        played: durationLabel(playedS, t, fmt),
        invalid: durationLabel(invalidS, t, fmt),
      })
    : "";
  return (
    <section className="ml-compare-measures" aria-label={title} data-testid="compare-measures">
      <header className="ml-compare-measures__head">
        <h2 className="ml-compare-measures__title">{title}</h2>
        <span className="ml-compare-measures__sub">{sub}</span>
        <span className="ml-compare-grow" />
        <span className="ml-compare-measures__legend">
          <span className="ml-compare-measures__legend-item">
            <span className="ml-compare-dot ml-compare-dot--real" />
            {t("compare.measures.real")}
          </span>
          <span className="ml-compare-measures__legend-item">
            <span className="ml-compare-dot ml-compare-dot--sim" />
            {t("compare.measures.sim")}
          </span>
        </span>
        <Button
          label={t(tableOpen ? "compare.measures.bars" : "compare.measures.table")}
          size="panel"
          pressed={tableOpen}
          onClick={() => useCompare.getState().setTableOpen(!tableOpen)}
          testId="compare-table-toggle"
        >
          {t(tableOpen ? "compare.measures.bars" : "compare.measures.table")}
        </Button>
        <HelpButton label={t("compare.measures.help")} content={help} open={helpOpen} onOpenChange={setHelpOpen} />
      </header>
      {tableOpen ? <MeasureTable real={real} sim={sim} base={base} /> : <MeasureBars real={real} sim={sim} base={base} />}
      <footer className="ml-compare-measures__foot">{t("compare.measures.footer")}</footer>
    </section>
  );
}

function ratioText(real: number, sim: number, fmt: Formatters): string {
  return Number.isFinite(real) && Number.isFinite(sim) && real !== 0 && Math.sign(real) === Math.sign(sim) ? `×${fmt.compact(sim / real, 3)}` : "–";
}

function MeasureBars({ real, sim, base }: { real: MeasureResult | null; sim: MeasureResult | null; base: string }): ReactElement {
  const { t, fmt } = useI18n();
  return (
    <div className="ml-compare-measures__grid">
      {MEASURE_COLUMNS.map((ids, column) => (
        <div key={column} className="ml-compare-measures__col">
          <div className="ml-compare-measures__row ml-compare-measures__row--head">
            <span>{t("compare.measures.measure")}</span>
            <span className="ml-compare-num">{t("compare.measures.real")}</span>
            <span className="ml-compare-num">{t("compare.measures.sim")}</span>
            <span className="ml-compare-scale">
              <span className="ml-compare-scale__lo">{t("compare.measures.div")}</span>
              <span className="ml-compare-scale__mid">{t("compare.measures.ratio")}</span>
              <span className="ml-compare-scale__hi">{t("compare.measures.mul")}</span>
            </span>
          </div>
          {ids.map((id) => (
            <MeasureRow key={id} id={id} real={real?.[id].value ?? Number.NaN} sim={sim?.[id].value ?? Number.NaN} base={base} t={t} fmt={fmt} />
          ))}
        </div>
      ))}
    </div>
  );
}

function MeasureRow({ id, real, sim, base, t, fmt }: { id: MeasureId; real: number; sim: number; base: string; t: Translate; fmt: Formatters }): ReactElement {
  const ratio = ratioPosition(real, sim);
  const x = ratio ? 50 + 50 * ratio.position : 50;
  return (
    <div className="ml-compare-measures__row" data-testid={`compare-measure-${id}`} data-real={real} data-sim={sim}>
      <span className="ml-compare-measures__name">
        {t(`compare.m.${id}` as const)} <span className="ml-compare-muted">{measureUnit(id, base, t)}</span>
      </span>
      <span className="ml-compare-num ml-compare-strong">{measureText(id, real, fmt)}</span>
      <span className="ml-compare-num">{measureText(id, sim, fmt)}</span>
      <span className="ml-compare-ratio" role="img" aria-label={ratio ? t("compare.measures.ratioValue", { ratio: ratioText(real, sim, fmt) }) : t("compare.measures.noRatio")}>
        <span className="ml-compare-ratio__track" />
        <span className="ml-compare-ratio__centre" />
        {ratio && <span className="ml-compare-ratio__span" style={{ left: `${Math.min(50, x).toFixed(1)}%`, width: `${Math.abs(x - 50).toFixed(1)}%` }} />}
        {Number.isFinite(real) && <span className="ml-compare-dot ml-compare-dot--real ml-compare-ratio__real" />}
        {ratio && <span className={`ml-compare-dot ml-compare-dot--sim ml-compare-ratio__sim${ratio.clamped ? " ml-compare-ratio__sim--clamped" : ""}`} style={{ left: `${x.toFixed(1)}%` }} />}
      </span>
    </div>
  );
}

function MeasureTable({ real, sim, base }: { real: MeasureResult | null; sim: MeasureResult | null; base: string }): ReactElement {
  const { t, fmt } = useI18n();
  return (
    <div className="ml-compare-table-wrap">
      <table className="ml-compare-table" data-testid="compare-table">
        <thead>
          <tr>
            <th scope="col">{t("compare.measures.measure")}</th>
            <th scope="col">{t("compare.measures.unit")}</th>
            <th scope="col" className="ml-compare-num">
              {t("compare.measures.real")}
            </th>
            <th scope="col" className="ml-compare-num">
              {t("compare.measures.sim")}
            </th>
            <th scope="col" className="ml-compare-num">
              {t("compare.measures.ratio")}
            </th>
            <th scope="col" className="ml-compare-num">
              {t("compare.measures.samplesReal")}
            </th>
            <th scope="col" className="ml-compare-num">
              {t("compare.measures.samplesSim")}
            </th>
          </tr>
        </thead>
        <tbody>
          {MEASURE_IDS.map((id) => {
            const r = real?.[id] ?? { value: Number.NaN, samples: 0 };
            const s = sim?.[id] ?? { value: Number.NaN, samples: 0 };
            return (
              <tr key={id}>
                <th scope="row">{t(`compare.m.${id}` as const)}</th>
                <td>{measureUnit(id, base, t)}</td>
                <td className="ml-compare-num ml-compare-strong">{measureText(id, r.value, fmt)}</td>
                <td className="ml-compare-num">{measureText(id, s.value, fmt)}</td>
                <td className="ml-compare-num">{ratioText(r.value, s.value, fmt)}</td>
                <td className="ml-compare-num">{fmt.integer(r.samples)}</td>
                <td className="ml-compare-num">{fmt.integer(s.samples)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}


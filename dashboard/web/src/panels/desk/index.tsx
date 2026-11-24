import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { FEE_SCHEDULES, type FeeScheduleId } from "../../core/agents";
import { useApp } from "../../app/appState";
import { useSessionModel } from "../../app/sessionModel";
import { useMarks } from "../../core/marks";
import type { FeedStore } from "../../core/store";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { Button, Field, Segmented, Select } from "../../ui";
import { formatDuration, signed, usePoll } from "../flow-by-agent/common";
import { effectiveSchedule, feeKey, scheduleOptions, useFeeChoice } from "../inventory-pnl/feeChoice";
import { trackerOf } from "../inventory-pnl/tracker";
import { useFeedStore } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import { deskFigures, openOrders, queueAheadBound, seatLatency, seatModelFee, sessionAltered, type OpenOrder } from "./deskData";
import { OrderTicket } from "./OrderTicket";
import type { FormError } from "../../screens/lab/actions";
import "./desk.css";

/**
 * Event that asks the application for a new session with a desk seat (`detail: { seats }`). The screen that
 * creates sessions listens for it; until it exists, the request is only announced.
 */
export const NEW_SESSION_EVENT = "marketlab:new-session";

// Follow every store from its first quantum, so the fills of the desk are all counted.
const follow = (store: FeedStore | null): void => {
  if (store?.agents) trackerOf(store);
};
follow(useApp.getState().store);
useApp.subscribe((state) => follow(state.store));

/** Fills shown under the open orders. */
const RECENT_FILLS = 5;

function SideMark({ side }: { side: 1 | -1 }): ReactElement {
  return <span className={`ml-ag-desk__side ml-ag-desk__side--${side > 0 ? "buy" : "sell"}`} aria-hidden />;
}

function Figure({ label, value, unit }: { label: string; value: string; unit: string }): ReactElement {
  return (
    <div className="ml-ag-desk__figure">
      <span className="ml-ag-desk__label">{label}</span>
      <span className="ml-ag-desk__big">
        {value} <span className="ml-ag-desk__unit">{unit}</span>
      </span>
    </div>
  );
}

function Line({ label, value }: { label: string; value: string }): ReactElement {
  return (
    <div className="ml-ag-desk__line">
      <span className="ml-ag-muted">{label}</span>
      <span className="ml-ag-num">{value}</span>
    </div>
  );
}

function PureSession({ t, store, interactive }: { t: Translate; store: FeedStore; interactive: boolean }): ReactElement {
  const [asked, setAsked] = useState(false);
  const [errors, setErrors] = useState<FormError[]>([]);
  return (
    <div className="ml-ag-desk__pure" data-testid="desk-pure">
      <p className="ml-ag-desk__pure-title">
        <span className="ml-ag-mark ml-ag-mark--stripe ml-ag-owner--own" aria-hidden />
        <span className="ml-ag-desk__pure-name">{t("agents.desk.title")}</span>
        <span className="ml-ag-faint">{t("agents.desk.noSeat")}</span>
      </p>
      {!interactive && <p className="ml-ag-desk__pure-text">{t("agents.desk.pureText")}</p>}
      {interactive ? (
        <OrderTicket store={store} interactive={interactive} errors={errors} onErrors={setErrors} />
      ) : (
        <div>
          <Button
            label={t("agents.desk.newSession")}
            onClick={() => {
              window.dispatchEvent(new CustomEvent(NEW_SESSION_EVENT, { detail: { seats: 1 } }));
              setAsked(true);
            }}
            testId="desk-new-session"
          >
            {t("agents.desk.newSession")}
          </Button>
        </div>
      )}
      {asked && <p className="ml-ag-desk__pure-text ml-ag-faint">{t("agents.desk.newSessionAsked")}</p>}
    </div>
  );
}

function priceText(store: FeedStore, fmt: Formatters, absoluteTicks: number | null, t: Translate): string {
  return absoluteTicks === null ? t("agents.desk.market") : fmt.fixed(absoluteTicks * store.feed.tick_size, 2);
}

function DeskPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const model = useSessionModel().short;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const hello = useApp((state) => state.hello);
  const capabilities = useApp((state) => state.capabilities);
  const session = useApp((state) => state.session);
  const injectionSeen = useMarks((state) => state.marks.some((mark) => mark.kind === "injection"));
  const chosen = useFeeChoice((state) => state.schedule);
  const setSchedule = useFeeChoice((state) => state.setSchedule);
  const [seatIndex, setSeatIndex] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(false);
  const [ticketErrors, setTicketErrors] = useState<FormError[]>([]);

  const agents = store.agents;
  const tracker = agents ? trackerOf(store) : null;
  const version = usePoll(() => `${agents?.desk.version ?? -1}:${tracker?.version ?? -1}:${store.version}`, 500);
  const specSeats = (hello?.session.spec.seats ?? []) as readonly unknown[];
  const seats = agents?.desk.seats ?? [];
  const seatCount = Math.max(specSeats.length, seats.length);
  const seat = seats[Math.min(seatIndex, seats.length - 1)] ?? null;
  const modelFees = usePoll(() => agents?.accounts.hasFee ?? false, 500);
  const schedule = effectiveSchedule(chosen, modelFees);

  // The latest passive limit the exchange rejected because it would have taken on arrival (`POST_ONLY_WOULD_TAKE`):
  // the reports only come in the block after it, so the page keeps its instant.
  const postOnlyRejectedNs = useRef<number | null>(null);
  for (const report of seat?.reports ?? []) {
    if (report.status === "REJECTED" && report.reason === "POST_ONLY_WOULD_TAKE" && typeof report.ts === "number") postOnlyRejectedNs.current = Math.max(postOnlyRejectedNs.current ?? 0, report.ts);
  }

  // The recent fills shown are those that fit whole below the orders: a list cut through a row at the foot of
  // the panel would read as if that were all.
  const tableRef = useRef<HTMLDivElement | null>(null);
  const fillHeight = useRef(0);
  const [fitFills, setFitFills] = useState(RECENT_FILLS);
  const [tableSize, setTableSize] = useState(0);
  useEffect(() => {
    const table = tableRef.current;
    if (!table || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setTableSize(table.clientHeight));
    observer.observe(table);
    return () => observer.disconnect();
  }, [tracker, seatCount]);
  useLayoutEffect(() => {
    const table = tableRef.current;
    if (!table) return;
    const row = table.querySelector<HTMLElement>(".ml-ag-desk__fill");
    if (row) fillHeight.current = row.getBoundingClientRect().height;
    const rowHeight = fillHeight.current;
    if (rowHeight <= 0) return;
    const content = Array.from(table.children).reduce((sum, child) => sum + (child as HTMLElement).offsetHeight, 0);
    const slack = table.clientHeight - content;
    if (slack < -0.5 && fitFills > 0) setFitFills(Math.max(0, fitFills - Math.ceil(-slack / rowHeight)));
    else if (slack >= rowHeight && fitFills < RECENT_FILLS) setFitFills(Math.min(RECENT_FILLS, fitFills + Math.floor(slack / rowHeight)));
  });
  void tableSize;

  const view = useMemo(() => {
    if (!tracker || seatCount === 0) return null;
    const midOffset = store.touch.mid.last();
    const midAbsolute = store.feed.price_base + midOffset;
    const seatAt = seat ? Number(seat.seat) : seatIndex;
    const seatNumber = Number.isInteger(seatAt) ? seatAt : seatIndex;
    const { tick_size: tick, lot_size: lot } = store.feed;
    const modelFee = agents ? seatModelFee(agents, seatNumber, tick, lot, midAbsolute * tick) : Number.NaN;
    const figures = deskFigures(seat, tracker, FEE_SCHEDULES[schedule], midAbsolute, modelFee);
    return { figures, orders: openOrders(seat), fills: tracker.fills.slice(-RECENT_FILLS).reverse(), midKnown: midOffset === midOffset };
  }, [tracker, seatCount, seat, seatIndex, schedule, version, store, agents]);

  const interactive = store.feed.caps?.interactive === true && capabilities.inject && typeof session?.source.inject === "function";
  const seatId = seat ? Number(seat.seat) : seatIndex;
  const send = (action: Record<string, unknown>): void => {
    const inject = session?.source.inject?.bind(session.source);
    if (!interactive || !inject) return;
    setBusy(true);
    setMessage(null);
    inject(action)
      .then((ack) => setMessage(ack.ok ? t("agents.desk.sent") : t("agents.desk.refused", { reason: ack.reason ?? "" })))
      .catch((error: unknown) => setMessage(t("agents.desk.refused", { reason: error instanceof Error ? error.message : String(error) })))
      .finally(() => setBusy(false));
  };
  const cancel = (order: OpenOrder) => send({ kind: "cancel", seat: seatId, order_id: order.id });
  const cancelAll = () => send({ kind: "cancel_all", seat: seatId });
  const close = () => {
    const position = view?.figures.position ?? 0;
    if (position === 0) return;
    send({ kind: "large_order", seat: seatId, side: position > 0 ? -1 : 1, qty: Math.abs(position) });
  };

  const latency = seatLatency(specSeats, seatId);
  const latencyText = !Number.isFinite(latency.inbound)
    ? "–"
    : latency.inbound === latency.outbound || !Number.isFinite(latency.outbound)
      ? formatDuration(latency.inbound, fmt, t)
      : t("agents.desk.latencyBoth", { entry: formatDuration(latency.inbound, fmt, t), exit: formatDuration(latency.outbound, fmt, t) });

  const rejectedNs = postOnlyRejectedNs.current;
  const rejected = rejectedNs !== null && store.timeNs - rejectedNs < 30e9 ? t("lab.desk.postOnlyRejected", { t: fmt.clock(rejectedNs, 0) }) : null;
  const status = message ?? rejected ?? (seatCount === 0 ? t(sessionAltered(hello?.session, injectionSeen) ? "agents.desk.statusPureAltered" : "agents.desk.statusPure", { model }) : interactive ? t("agents.desk.statusInteractive") : t("agents.desk.statusReadOnly"));
  const quote = (tickLots: number) => signed(fmt, store.quoteOf(tickLots), 2);

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={bodyRef}
      requires={["accounts"]}
      status={<span className="ml-ag-ellipsis" title={status}>{status}</span>}
      toolbar={
        seatCount > 0 ? (
          <>
            {interactive && (
              <Button label={ticketOpen ? t("lab.ticket.hide") : t("lab.ticket.open")} pressed={ticketOpen} onClick={() => setTicketOpen(!ticketOpen)} testId="desk-ticket-toggle">
                {t("lab.ticket.open")}
              </Button>
            )}
            {seatCount > 1 && (
              <Segmented<number>
                label={t("agents.desk.seat")}
                value={seatIndex}
                options={Array.from({ length: seatCount }, (_, i) => ({ value: i, label: t("agents.desk.seatN", { n: i }) }))}
                onChange={setSeatIndex}
              />
            )}
            <Field label={t("agents.fee")}>
              <Select<FeeScheduleId>
                label={t("agents.fee")}
                value={schedule}
                options={scheduleOptions(modelFees).map((id) => ({ value: id, label: t(feeKey(id)) }))}
                onChange={setSchedule}
              />
            </Field>
          </>
        ) : undefined
      }
    >
      {seatCount === 0 || !view ? (
        <PureSession t={t} store={store} interactive={interactive} />
      ) : (
        <div className={`ml-ag-desk${ticketOpen && interactive ? " ml-ag-desk--ticket" : ""}`} data-testid="desk-seat">
          {ticketOpen && interactive && <OrderTicket store={store} interactive={interactive} errors={ticketErrors} onErrors={setTicketErrors} />}
          <div className="ml-ag-desk__figures">
            <Figure label={t("agents.desk.position")} value={signed(fmt, store.qtyOf(view.figures.position), 3)} unit={t("unit.base")} />
            <Figure label={t("agents.desk.pnlTotal")} value={view.midKnown && Number.isFinite(view.figures.total) ? quote(view.figures.total) : "–"} unit={t("unit.quote")} />
            <Line label={t("agents.desk.averagePrice")} value={Number.isFinite(view.figures.averagePrice) ? fmt.fixed(store.priceOf(view.figures.averagePrice), 2) : "–"} />
            <Line label={t("agents.desk.byPrice")} value={view.midKnown ? quote(view.figures.byPrice) : "–"} />
            <Line label={t("agents.desk.latency")} value={latencyText} />
            <Line label={t("agents.desk.fees")} value={Number.isFinite(view.figures.fees) ? quote(-view.figures.fees) : "–"} />
          </div>
          <div className="ml-ag-desk__table" ref={tableRef}>
            <div className="ml-ag-desk__orders-head" role="row">
              <span role="columnheader">{t("agents.desk.col.order")}</span>
              <span className="ml-ag-num" role="columnheader">
                {t("agents.desk.col.price")}
              </span>
              <span className="ml-ag-num" role="columnheader">
                {t("unit.base")}
              </span>
              <span className="ml-ag-num" role="columnheader" title={t("lab.desk.col.aheadHelp")}>
                {t("lab.desk.col.ahead")}
              </span>
              <span role="columnheader" />
            </div>
            <div className="ml-ag-desk__orders" data-testid="desk-orders">
              {view.orders.length === 0 ? (
                <p className="ml-ag-desk__empty">{t("agents.desk.noOrders")}</p>
              ) : (
                view.orders.map((order) => {
                  const side = order.side > 0 ? store.book.bids : store.book.asks;
                  const level = order.price === null ? Number.NaN : side.quantityAt(order.price - store.feed.price_base);
                  // A bound, not the queue: everything else resting at that price may be ahead of the order, and
                  // the order of arrival at the level is not known.
                  const ahead = queueAheadBound(level, order.remaining);
                  return (
                    <div key={String(order.id)} className="ml-ag-desk__order" role="row">
                      <span className="ml-ag-desk__kind">
                        <SideMark side={order.side} />
                        {t(order.side > 0 ? "agents.desk.buy" : "agents.desk.sell")}
                      </span>
                      <span className="ml-ag-num">{priceText(store, fmt, order.price, t)}</span>
                      <span className="ml-ag-num">{fmt.fixed(store.qtyOf(order.remaining), 3)}</span>
                      <span className="ml-ag-num ml-ag-muted" title={t("lab.desk.col.aheadHelp")}>
                        {Number.isFinite(ahead) ? t("lab.desk.ahead", { qty: fmt.fixed(store.qtyOf(ahead), 3) }) : "–"}
                      </span>
                      <Button label={t("agents.desk.cancel")} icon={<span className="ml-ag-desk__x" aria-hidden />} disabled={!interactive || busy} onClick={() => cancel(order)} />
                    </div>
                  );
                })
              )}
            </div>
            <div className="ml-ag-desk__fills-head">{t("agents.desk.fills")}</div>
            <div className="ml-ag-desk__fills" data-testid="desk-fills">
              {view.fills.length === 0 ? (
                <p className="ml-ag-desk__empty">{t("agents.desk.noFills")}</p>
              ) : (
                view.fills.slice(0, fitFills).map((fill, i) => (
                  <div key={`${fill.tsNs}-${i}`} className="ml-ag-desk__fill">
                    <span className="ml-ag-muted ml-ag-num">{fmt.clock(fill.tsNs, 1)}</span>
                    <span className="ml-ag-desk__kind">
                      <SideMark side={fill.side} />
                      {t(fill.maker ? "agents.desk.fillMaker" : "agents.desk.fillTaker", { side: t(fill.side > 0 ? "agents.desk.buy" : "agents.desk.sell") })}
                    </span>
                    <span className="ml-ag-num">{fmt.fixed(store.qtyOf(fill.lots), 3)}</span>
                    <span className="ml-ag-num">{fmt.fixed(store.priceOf(fill.price), 2)}</span>
                  </div>
                ))
              )}
            </div>
          </div>
          <div className="ml-ag-desk__actions">
            <Button label={t("agents.desk.cancelAll")} disabled={!interactive || busy || view.orders.length === 0} onClick={cancelAll} testId="desk-cancel-all">
              {t("agents.desk.cancelAll")}
            </Button>
            <Button label={t("agents.desk.close")} disabled={!interactive || busy || view.figures.position === 0} onClick={close} testId="desk-close">
              {t("agents.desk.close")}
            </Button>
          </div>
        </div>
      )}
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "desk",
  title: "agents.desk.title",
  Component: DeskPanel,
};

export default plugin;

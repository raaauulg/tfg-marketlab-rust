// The ticket of the own desk: side, size, market or passive limit and its price, sent as a `large_order`
// (protocol §3). The fields are shared with the «own order» of the Laboratorio's injection panel. In a session
// without seats the first order rebuilds the session with one seat (§3, `large_order`), and the ticket says so
// and how long it should take.

import type { ReactElement } from "react";
import { useApp } from "../../app/appState";
import type { FeedStore } from "../../core/store";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { buildOrder, describeAction, touchPrice, type FormError, type Touch } from "../../screens/lab/actions";
import { FormRow, NumberField } from "../../screens/lab/controls";
import { durationText, useRefusalText } from "../../screens/lab/hooks";
import { injectLimits, useLab } from "../../screens/lab/labState";
import { noAnswerText } from "../../screens/lab/refusals";
import { Button, Segmented } from "../../ui";
import { usePolled } from "../shared/context";

/** Rebuilds run about 25 times faster than real time (protocol §3.1). */
export const REBUILD_SPEED = 25;

export function errorFor(errors: readonly FormError[], field: string, t: Translate): string | null {
  const error = errors.find((candidate) => candidate.field === field);
  return error ? t(error.key, error.params) : null;
}

/** Ranges written with the separators of the interface (a `price` with its two decimals). */
export function rangeParams(fmt: Formatters, params: Record<string, string | number> | undefined): Record<string, string | number> | undefined {
  if (!params) return params;
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params)) out[key] = typeof value === "number" ? (key === "price" ? fmt.fixed(value, 2) : fmt.compact(value, 6)) : value;
  return out;
}

/** The touch of a store in quote units. */
export function touchOf(store: FeedStore): Touch {
  const price = (offset: number): number => (Number.isFinite(offset) ? store.priceOf(offset) : Number.NaN);
  return { bid: price(store.touch.bid.last()), ask: price(store.touch.ask.last()) };
}

/** The fields of an order. */
export function OrderFields({ store, errors, disabled }: { store: FeedStore; errors: readonly FormError[]; disabled?: boolean }): ReactElement {
  const { t, fmt } = useI18n();
  const order = useLab((state) => state.order);
  const setOrder = useLab((state) => state.setOrder);
  const limits = injectLimits();
  const base = store.feed.base ?? t("unit.base");
  const quote = store.feed.quote ?? t("unit.quote");
  const errorText = (field: string): string | null => {
    const error = errors.find((candidate) => candidate.field === field);
    return error ? t(error.key, rangeParams(fmt, error.params)) : null;
  };
  // A passive limit rests at the touch of its side, and follows it as the market moves, until a price is typed;
  // a change of side goes back to the touch of the new side.
  const touch = usePolled(() => touchOf(store), 500);
  const following = !Number.isFinite(order.limitPrice);
  const shownPrice = following ? touchPrice(order.side, touch) : order.limitPrice;
  return (
    <>
      <FormRow label={t("lab.inject.side")}>
        <Segmented<number>
          label={t("lab.inject.side")}
          size="bar"
          value={order.side}
          options={[
            { value: 1, label: t("lab.inject.buy") },
            { value: -1, label: t("lab.inject.sell") },
          ]}
          onChange={(side) => setOrder({ side: side > 0 ? 1 : -1, limitPrice: Number.NaN })}
          testId="order-side"
        />
      </FormRow>
      <FormRow label={t("lab.inject.size")} error={errorText("qty")}>
        <NumberField label={t("lab.inject.size")} value={order.qty} decimals={2} unit={base} onChange={(qty) => setOrder({ qty })} invalid={errorText("qty") !== null} disabled={disabled} testId="order-qty" />
        <span className="ml-lab-range">{t("lab.inject.range.qty", { lo: fmt.compact(limits.large_order.qty_base[0], 4), hi: fmt.compact(limits.large_order.qty_base[1], 4), unit: base })}</span>
      </FormRow>
      <FormRow label={t("lab.inject.type")}>
        <Segmented<string>
          label={t("lab.inject.type")}
          size="bar"
          value={order.type}
          options={[
            { value: "market", label: t("lab.inject.market") },
            { value: "limit", label: t("lab.inject.limit") },
          ]}
          onChange={(type) => setOrder({ type: type === "limit" ? "limit" : "market", limitPrice: Number.NaN })}
          testId="order-type"
        />
      </FormRow>
      {order.type === "limit" && (
        <FormRow label={t("lab.inject.price")} error={errorText("limitPrice")}>
          <NumberField label={t("lab.inject.price")} value={shownPrice} decimals={2} unit={quote} onChange={(limitPrice) => setOrder({ limitPrice })} invalid={errorText("limitPrice") !== null} disabled={disabled} testId="order-price" />
          {following ? (
            <span className="ml-lab-range" title={t("lab.inject.priceTouchTitle")} data-testid="order-price-touch">
              {t("lab.inject.priceTouch")}
            </span>
          ) : (
            <button type="button" className="ml-link" title={t("lab.inject.priceTouchTitle")} onClick={() => setOrder({ limitPrice: Number.NaN })} disabled={disabled} data-testid="order-price-reset">
              {t("lab.inject.priceToTouch")}
            </button>
          )}
        </FormRow>
      )}
    </>
  );
}

/** Seat the orders go to, and whether the session has seats yet. */
export function deskSeat(): { seat: number; pure: boolean } {
  const seats = (useApp.getState().hello?.session.spec.seats ?? []) as unknown[];
  return { seat: 0, pure: seats.length === 0 };
}

/** The note of a session without seats: the first order rebuilds it, and about how long that takes. */
export function PureNote({ store }: { store: FeedStore }): ReactElement {
  const { t, fmt } = useI18n();
  const eta = durationText(t, fmt, store.timeNs / 1e9 / REBUILD_SPEED);
  return (
    <p className="ml-lab-note ml-lab-note--accent" data-testid="ticket-pure">
      {t("lab.ticket.pure", { eta })}
    </p>
  );
}

/**
 * Builds and sends the order of the form, now or held for `atNs`; returns the errors of the form (empty when it
 * was sent).
 */
export function sendOrder(store: FeedStore, t: Translate, fmt: Formatters, atNs: number | null = null): FormError[] {
  const { seat } = deskSeat();
  const built = buildOrder(useLab.getState().order, { seat, tickSize: store.feed.tick_size, lotSize: store.feed.lot_size }, injectLimits(), atNs, touchOf(store));
  if (!built.ok) return built.errors;
  const what = describeAction(built.action, store.feed.lot_size);
  void useLab.getState().send(built.action, t("lab.inject.sent", { what: t(what.key, rangeParams(fmt, what.params)) }));
  return [];
}

/** The ticket of the desk panel. */
export function OrderTicket({ store, interactive, errors, onErrors }: { store: FeedStore; interactive: boolean; errors: readonly FormError[]; onErrors(errors: FormError[]): void }): ReactElement {
  const { t, fmt } = useI18n();
  const outcome = useLab((state) => state.inject);
  const { pure } = deskSeat();
  return (
    <div className="ml-lab-ticket" data-testid="order-ticket">
      <OrderFields store={store} errors={errors} disabled={!interactive} />
      {pure && interactive && <PureNote store={store} />}
      {!interactive && <p className="ml-lab-note">{t("lab.ticket.readOnly")}</p>}
      <div className="ml-lab-ticket__actions">
        <Button label={t("lab.ticket.send")} variant="primary" size="bar" disabled={!interactive || outcome.state === "sending"} onClick={() => onErrors(sendOrder(store, t, fmt))} testId="ticket-send">
          {t("lab.ticket.send")}
        </Button>
        <Outcome />
      </div>
    </div>
  );
}

/** What the session answered to the latest injection. */
export function Outcome(): ReactElement | null {
  const { t } = useI18n();
  const outcome = useLab((state) => state.inject);
  const refusal = useRefusalText();
  if (outcome.state === "idle") return null;
  const text =
    outcome.state === "sending"
      ? t("lab.inject.sending")
      : outcome.state === "sent"
        ? (outcome.text ?? "")
        : outcome.state === "unanswered"
          ? noAnswerText(outcome.why, t)
          : t("lab.inject.refused", { reason: refusal(outcome.refusal) });
  return (
    <span className={`ml-lab-outcome ml-lab-outcome--${outcome.state}`} role={outcome.state === "refused" ? "alert" : "status"} data-testid="inject-outcome">
      {text}
    </span>
  );
}

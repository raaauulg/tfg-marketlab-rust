// The phase of the market on screen, in the session bar (protocol draft 7): shown only when it is not continuous
// trading (an auction, a closed or a halted market), so a session of the reference model, which trades without
// interruption, shows nothing here. The bar has room for the name of the phase only: the indicative price and
// volume of an auction and the instant the phase ends are in its title. The phase is that of instrument 0 of the
// feed on screen: the last `phase` event, else what its calendar implies at the clock (see `FeedSession.phase`).

import { useEffect, useRef, type ReactElement } from "react";
import { MARKET_PHASES, instrumentOf, type MarketPhase } from "../core/protocol";
import { scheduler } from "../core/render/scheduler";
import { useI18n } from "../i18n";
import { useApp } from "./appState";

function decimalsOf(step: number): number {
  return step > 0 && step < 1 ? Math.min(8, Math.round(-Math.log10(step))) : 0;
}

export function MarketPhaseBadge(): ReactElement {
  const { t, fmt } = useI18n();
  const session = useApp((state) => state.session);
  const store = useApp((state) => state.store);
  const ref = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let last = "";
    return scheduler.add({
      id: "market-phase",
      frame() {
        const element = ref.current;
        const text = textRef.current;
        if (!element || !text) return false;
        const state = session && store ? session.phase(store.feed.feed, 0, store.timeNs) : null;
        const phase = state?.phase ?? "continuous";
        let label = "";
        let title = "";
        if (state && store && phase !== "continuous") {
          const known = (MARKET_PHASES as readonly string[]).includes(phase);
          const name = known ? t(`phase.${phase as MarketPhase}`) : t("phase.unknown", { phase });
          label = name;
          const symbol = instrumentOf(store.feed, 0)?.symbol ?? store.feed.symbol;
          title =
            state.untilNs !== undefined
              ? t("phase.titleUntil", { symbol, phase: name, clock: fmt.clock(state.untilNs, 1) })
              : t("phase.title", { symbol, phase: name });
          if (phase === "auction" && state.indicative) {
            const price = fmt.fixed(store.priceOf(state.indicative.p), decimalsOf(store.feed.tick_size));
            const qty = `${fmt.fixed(store.qtyOf(state.indicative.q), decimalsOf(store.feed.lot_size))}${store.feed.base ? ` ${store.feed.base}` : ""}`;
            title = `${title} ${t("phase.indicative", { price, qty })}`;
          }
        }
        const key = `${phase}|${label}|${title}`;
        if (key !== last) {
          last = key;
          element.hidden = label === "";
          element.dataset.phase = phase;
          element.title = title;
          text.textContent = label;
        }
        return false;
      },
    });
  }, [session, store, t, fmt]);

  return (
    <span ref={ref} className="ml-verify ml-phase" data-testid="market-phase" hidden>
      <span className="ml-phase__dot" aria-hidden="true" />
      <span ref={textRef} data-testid="market-phase-text" />
    </span>
  );
}

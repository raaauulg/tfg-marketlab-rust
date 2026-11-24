// The guided tour of Mercado on screen: the page dimmed except the panel of the step, a card beside it with the
// step's text («Atrás», «Siguiente», «Saltar el recorrido») and, under it, «Lo que queda». Arrows move between steps,
// Esc leaves; the focus stays in the card while it is open and goes back where it was when it closes.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { ChevronRightIcon, CloseIcon } from "../../ui";
import { useUi } from "../uiState";
import { pickTarget, readSeen, shouldAutoStart, TOUR_STEPS, useTour } from "./tourState";
import "./tour.css";

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Room left around the highlight and between it and the card, in px. */
const PAD = 3;
const GAP = 14;
const MARGIN = 12;

function visible(element: Element | null): Element | null {
  if (!element) return null;
  const box = element.getBoundingClientRect();
  return box.width > 0 && box.height > 0 ? element : null;
}

function unionOf(elements: Element[]): Box | null {
  if (elements.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const element of elements) {
    const box = element.getBoundingClientRect();
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.right);
    bottom = Math.max(bottom, box.bottom);
  }
  return { left: left - PAD, top: top - PAD, width: right - left + 2 * PAD, height: bottom - top + 2 * PAD };
}

/**
 * Where the cards go: beside the highlight if there is room (right, then left), else below or above it, always inside
 * the window. A panel too large for any of these (the depth map across the middle of a small window) gets the place,
 * among those, where the cards cover the least of it.
 */
export function placeCards(target: Box | null, size: { width: number; height: number }, view: { width: number; height: number }): { left: number; top: number } {
  const clampTop = (top: number) => Math.max(MARGIN, Math.min(top, view.height - size.height - MARGIN));
  const clampLeft = (left: number) => Math.max(MARGIN, Math.min(left, view.width - size.width - MARGIN));
  if (!target) return { left: clampLeft((view.width - size.width) / 2), top: clampTop((view.height - size.height) / 2) };
  const right = target.left + target.width + GAP;
  if (right + size.width <= view.width - MARGIN) return { left: right, top: clampTop(target.top) };
  const left = target.left - GAP - size.width;
  if (left >= MARGIN) return { left, top: clampTop(target.top) };
  const below = target.top + target.height + GAP;
  if (below + size.height <= view.height - MARGIN) return { left: clampLeft(target.left), top: below };
  const above = target.top - GAP - size.height;
  if (above >= MARGIN) return { left: clampLeft(target.left), top: above };
  const covered = (place: { left: number; top: number }) =>
    Math.max(0, Math.min(place.left + size.width, target.left + target.width) - Math.max(place.left, target.left)) *
    Math.max(0, Math.min(place.top + size.height, target.top + target.height) - Math.max(place.top, target.top));
  const candidates = [
    { left: clampLeft(right), top: clampTop(target.top) },
    { left: clampLeft(left), top: clampTop(target.top) },
    { left: clampLeft(target.left + target.width - size.width), top: clampTop(below) },
    { left: clampLeft(target.left + target.width - size.width), top: clampTop(above) },
  ];
  return candidates.reduce((best, place) => (covered(place) < covered(best) ? place : best));
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Tour(): ReactElement | null {
  const { t, fmt } = useI18n();
  const open = useTour((state) => state.open);
  const index = useTour((state) => state.step);
  const screen = useUi((state) => state.screen);
  const step = TOUR_STEPS[index];
  const cardsRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<Element | null>(null);
  const [target, setTarget] = useState<Box | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const shown = open && screen === "mercado";

  const measure = useCallback(() => {
    if (!step) return;
    const picked = pickTarget(step, (selector) => visible(document.querySelector(selector)));
    const box = unionOf(picked.elements);
    setTarget((old) => (old && box && Math.abs(old.left - box.left) < 0.5 && Math.abs(old.top - box.top) < 0.5 && Math.abs(old.width - box.width) < 0.5 && Math.abs(old.height - box.height) < 0.5 ? old : box));
    setNote(picked.note);
    const cards = cardsRef.current;
    if (cards) {
      const next = placeCards(box, { width: cards.offsetWidth, height: cards.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
      setPlace((old) => (old && Math.abs(old.left - next.left) < 0.5 && Math.abs(old.top - next.top) < 0.5 ? old : next));
    }
  }, [step]);

  useLayoutEffect(() => {
    if (shown) measure();
  }, [shown, measure, note, t]);

  // Panels move (a layout changes, a window is resized): the highlight follows them.
  useEffect(() => {
    if (!shown) return;
    const id = setInterval(measure, 400);
    window.addEventListener("resize", measure);
    return () => {
      clearInterval(id);
      window.removeEventListener("resize", measure);
    };
  }, [shown, measure]);

  // The focus goes to the card when the tour opens and back where it was when it closes. The cards are hidden until
  // they are placed, and a hidden button takes no focus: it is given once they are.
  const placed = place !== null;
  useEffect(() => {
    if (!shown) return;
    returnTo.current = document.activeElement;
    return () => {
      const back = returnTo.current as HTMLElement | null;
      if (back && typeof back.focus === "function" && document.contains(back)) back.focus();
    };
  }, [shown]);
  useEffect(() => {
    if (shown && placed) nextRef.current?.focus();
  }, [index, shown, placed]);

  // Esc and the arrows, before the shortcuts of the terminal see them.
  useEffect(() => {
    if (!shown) return;
    const onKey = (event: KeyboardEvent) => {
      const tour = useTour.getState();
      if (event.key === "Escape") tour.close();
      else if (event.key === "ArrowRight") tour.next();
      else if (event.key === "ArrowLeft") tour.back();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [shown]);

  if (!shown || !step) return null;

  const trap = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab" || !cardsRef.current) return;
    const items = [...cardsRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const total = TOUR_STEPS.length;
  const lastStep = index === total - 1;
  const titleId = "ml-tour-title";
  return (
    <div className="ml-tour" data-testid="tour" data-step={step.id}>
      <div
        className={`ml-tour__spot${target ? "" : " ml-tour__spot--none"}`}
        style={target ? { left: target.left, top: target.top, width: target.width, height: target.height } : undefined}
        data-testid="tour-spot"
        aria-hidden="true"
      />
      <div
        ref={cardsRef}
        className="ml-tour__cards"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={place ? { left: place.left, top: place.top } : { visibility: "hidden" }}
        onKeyDown={trap}
      >
        <section className="ml-tour__card">
          <header className="ml-tour__head">
            <span className="ml-tour__step" data-testid="tour-step">
              {t("tour.step", { n: fmt.integer(index + 1), total: fmt.integer(total) })}
            </span>
            <button type="button" className="ml-tour__close" aria-label={t("tour.close")} title={t("tour.close")} onClick={() => useTour.getState().close()} data-testid="tour-close">
              <CloseIcon size={11} />
            </button>
          </header>
          <h2 className="ml-tour__title" id={titleId} data-testid="tour-title">
            {t(step.title)}
          </h2>
          <p className="ml-tour__text">{t(step.text)}</p>
          {note && (
            <p className="ml-tour__note" data-testid="tour-note">
              {t(note as Parameters<typeof t>[0])}
            </p>
          )}
          {step.legend && (
            <ul className="ml-tour__legend">
              <li>
                <span className="ml-tour__swatch ml-tour__swatch--ask" aria-hidden="true" />
                {t("tour.book.ask")}
              </li>
              <li>
                <span className="ml-tour__swatch ml-tour__swatch--bid" aria-hidden="true" />
                {t("tour.book.bid")}
              </li>
              <li>
                <span className="ml-tour__swatch ml-tour__swatch--mid" aria-hidden="true" />
                {t("tour.book.mid")}
              </li>
            </ul>
          )}
          {step.foot && <p className="ml-tour__foot">{t(step.foot)}</p>}
          <div className="ml-tour__dots" aria-hidden="true">
            {TOUR_STEPS.map((candidate, i) => (
              <span key={candidate.id} className={`ml-tour__dot${i === index ? " ml-tour__dot--on" : ""}`} />
            ))}
          </div>
          <footer className="ml-tour__actions">
            <button type="button" className="ml-tour__skip" onClick={() => useTour.getState().close()} data-testid="tour-skip">
              {t("tour.skip")}
            </button>
            <span className="ml-tour__grow" />
            <button type="button" className="ml-btn ml-btn--bar" disabled={index === 0} onClick={() => useTour.getState().back()} data-testid="tour-back">
              {t("tour.back")}
            </button>
            <button type="button" ref={nextRef} className="ml-tour__next" onClick={() => useTour.getState().next()} data-testid="tour-next">
              {t(lastStep ? "tour.done" : "tour.next")}
              {!lastStep && <ChevronRightIcon size={10} className="ml-tour__chevron" />}
            </button>
          </footer>
          <p className="ml-tour__keys">{t("tour.keys")}</p>
        </section>
        <section className="ml-tour__card ml-tour__card--list" aria-label={t("tour.remaining")}>
          <h3 className="ml-tour__list-title">{t("tour.remaining")}</h3>
          <ol className="ml-tour__list" data-testid="tour-remaining">
            {TOUR_STEPS.map((candidate, i) => (
              <li key={candidate.id} className={`ml-tour__item${i === index ? " ml-tour__item--on" : ""}${i < index ? " ml-tour__item--done" : ""}`} aria-current={i === index ? "step" : undefined}>
                <button type="button" className="ml-tour__item-btn" onClick={() => useTour.getState().go(i)} data-testid={`tour-goto-${candidate.id}`}>
                  <span className="ml-tour__num">{fmt.integer(i + 1)}</span>
                  <span className="ml-tour__item-text">{t(candidate.title)}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}

/** Opens the tour by itself on the first visit to Mercado, once the book (or its equivalent) is on screen. */
export function useTourAutoStart(ready: boolean): void {
  const screen = useUi((state) => state.screen);
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !ready || screen !== "mercado") return;
    const param = new URLSearchParams(window.location.search).get("tour");
    const webdriver = typeof navigator !== "undefined" && navigator.webdriver === true;
    if (!shouldAutoStart({ seen: readSeen(), webdriver, param })) {
      done.current = true;
      return;
    }
    let tries = 0;
    const id = setInterval(() => {
      tries++;
      const found = pickTarget(TOUR_STEPS[0], (selector) => visible(document.querySelector(selector))).elements.length > 0;
      if (found || tries > 40) {
        clearInterval(id);
        done.current = true;
        if (useUi.getState().screen === "mercado") useTour.getState().start();
      }
    }, 250);
    return () => clearInterval(id);
  }, [ready, screen]);
}

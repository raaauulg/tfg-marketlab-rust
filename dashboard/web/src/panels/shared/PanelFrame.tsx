import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { useUi } from "../../app/uiState";
import { useI18n, type MessageKey } from "../../i18n";
import { useApp } from "../../app/appState";
import { DockBackIcon, HelpButton, IconButton, Kbd, onThemeChange, PauseIcon, PopOutIcon, type HelpContent } from "../../ui";
import { DockContext, floatPanel, useDock, usePlacement } from "../../workspace/dock";
import { badgeOf, missingCaps, type CapName } from "./caps";
import { FeedStoreContext } from "./context";
import { usePanelHelp } from "./help";
import { useInstant } from "./instant";
import { InstantBadge, InstantCorner, InstantOutside } from "./InstantBadge";
import "./panel.css";

export interface PanelFrameProps {
  /** Identifier of the panel plugin; also the key of its help. */
  panelId: string;
  title: MessageKey;
  /** Muted words after the title and the badge («profundidad completa», «velas · mid»). */
  subtitle?: ReactNode;
  /** A key written in the header itself (`Legend` with `edge="header"`). */
  legend?: ReactNode;
  /** Controls of the panel, on the right of the header. */
  toolbar?: ReactNode;
  /** Status line or controls shown in the footer; without it the panel has no footer. */
  status?: ReactNode;
  /** A key that must not cover the content (a `Legend` with `edge="strip"`): a strip between body and footer. */
  strip?: ReactNode;
  /** Container the renderer draws into. */
  bodyRef?: RefObject<HTMLDivElement | null>;
  /**
   * What the panel needs from its feed. When the feed lacks any of it, the body says so in a sentence instead
   * of staying empty.
   */
  requires?: readonly CapName[];
  /** The panel draws its own header (the strip of studies in a row): the frame keeps body and footer only. */
  bare?: boolean;
  /**
   * The panel shows the fixed instant when there is one (`instant.ts`): its header says which, in place of
   * «Congelado», and its body says so when that instant is no longer in memory.
   */
  instant?: boolean;
  children?: ReactNode;
}

/** The badge that names the feed a panel shows: SIM, REAL, or A / B when two worlds are compared. */
export function SourceBadge(): ReactElement | null {
  const store = useContext(FeedStoreContext);
  const hello = useApp((state) => state.hello);
  const t = useI18n((state) => state.t);
  if (!store) return null;
  const feeds = hello?.session.feeds ?? [store.feed];
  const kind = badgeOf(store.feed, feeds);
  return (
    <span className={`ml-panel__badge ml-panel__badge--${kind}`} title={t("panel.badge.title", { label: store.feed.label })} data-testid="source-badge">
      {t(`panel.badge.${kind}`)}
    </span>
  );
}

/**
 * Keeps a header on one line: when its content does not fit, rows of keys (`Choice`) become menus; then the
 * parts marked `data-collapse` give way, the highest number first, down to 1; then the header tightens
 * (`data-tight`: smaller gaps, and menus drop the name written before their value, which stays in their tooltip
 * and accessible name), and the parts that fit again come back; then the parts numbered 0 give way; if it still
 * does not fit, the header wraps onto a second line, which the overflow checker reports as a defect. Nothing is
 * ever cut.
 */
const fitChecks = new Set<{ header: HTMLElement; fit: (force?: boolean) => void }>();
let fitTimer: ReturnType<typeof setInterval> | null = null;
/** Style sheets of the page at the last check: a panel's own sheet can arrive after its first fit. */
let fitSheets = -1;

function checkFits(): void {
  const sheets = typeof document === "undefined" ? 0 : document.styleSheets.length;
  if (sheets !== fitSheets) {
    fitSheets = sheets;
    fitEpoch++;
  }
  // Headers that overflow now (fitted again whatever changed), and headers that gave something up earlier and
  // may have room for it again (fitted again when their content changed).
  for (const { header, fit } of fitChecks) {
    if (!header.isConnected) continue;
    if (header.scrollWidth > header.clientWidth + 0.5) fit(true);
    else if (header.hasAttribute("data-wrap") || header.hasAttribute("data-tight") || header.querySelector("[data-collapse][hidden]") !== null) fit();
  }
}

/**
 * Bumped when something outside the headers can change how wide their content is (a font finished loading, the
 * design tokens changed): every header fits again at its next chance.
 */
let fitEpoch = 0;
function newFitEpoch(): void {
  fitEpoch++;
  for (const { fit } of fitChecks) fit();
}
if (typeof document !== "undefined") document.fonts?.addEventListener?.("loadingdone", newFitEpoch);
onThemeChange(newFitEpoch);

interface FitMemo {
  header: HTMLElement | null;
  /** Records the mutations inside the header; only read synchronously (`takeRecords`), it has no callback. */
  watch: MutationObserver | null;
  fitted: boolean;
  resized: boolean;
  epoch: number;
}

export function useHeaderFit(ref: RefObject<HTMLElement | null>): void {
  // The outcome of a fit depends only on the content of the header, its width and the styles and fonts of the
  // page, and a fit measures the header several times, each time a layout of the page. Panels render their
  // frame several times a second (their slow readouts), so a fit runs only when one of those inputs changed
  // since the last one: a mutation inside the header, a new width or a new style epoch.
  const memo = useRef<FitMemo>({ header: null, watch: null, fitted: false, resized: false, epoch: -1 });
  const fit = (force = false): void => {
    const header = ref.current;
    if (!header) return;
    const state = memo.current;
    if (state.header !== header) {
      state.watch?.disconnect();
      state.watch = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => undefined);
      state.watch?.observe(header, { subtree: true, childList: true, characterData: true, attributes: true });
      state.header = header;
      state.fitted = false;
    }
    const mutated = state.watch ? state.watch.takeRecords().length > 0 : true;
    if (!force && state.fitted && !mutated && !state.resized && state.epoch === fitEpoch) return;
    state.resized = false;
    state.epoch = fitEpoch;
    state.fitted = true;
    fitHeader(header);
    // What the fit itself changed (its attributes, the parts it hid) is not a change of the content.
    state.watch?.takeRecords();
  };
  const fitHeader = (header: HTMLElement): void => {
    const parts = [...header.querySelectorAll<HTMLElement>("[data-collapse]")].sort(
      (a, b) => Number(b.dataset.collapse) - Number(a.dataset.collapse),
    );
    header.removeAttribute("data-wrap");
    header.removeAttribute("data-compact");
    header.removeAttribute("data-tight");
    for (const part of parts) part.hidden = false;
    const fits = (): boolean => header.scrollWidth <= header.clientWidth + 0.5;
    if (fits()) return;
    // Rows of keys become menus first; then the header tightens; then the optional parts give way; then the
    // header takes a second line.
    if (header.querySelector(".ml-choice")) {
      header.setAttribute("data-compact", "");
      if (fits()) return;
    }
    // The optional parts give way first (a chip of state, number 0, last of all); the header tightens before
    // that last one, and whatever fits again once it is tight comes back, the most important first.
    for (const part of parts) {
      if (fits()) return;
      if (Number(part.dataset.collapse) <= 0 && !header.hasAttribute("data-tight")) {
        header.setAttribute("data-tight", "");
        if (fits()) break;
      }
      part.hidden = true;
    }
    if (!fits() && !header.hasAttribute("data-tight")) header.setAttribute("data-tight", "");
    if (header.hasAttribute("data-tight")) {
      for (const part of [...parts].reverse()) {
        if (!part.hidden || !fits()) continue;
        part.hidden = false;
        if (!fits()) part.hidden = true;
      }
    }
    if (!fits()) header.setAttribute("data-wrap", "");
  };
  useLayoutEffect(() => fit());
  useEffect(() => {
    const header = ref.current;
    if (!header) return;
    let width = header.clientWidth;
    const observer = new ResizeObserver(() => {
      if (header.clientWidth === width) return;
      width = header.clientWidth;
      memo.current.resized = true;
      fit();
    });
    observer.observe(header);
    // Figures in a header change without the frame rendering again (a price, a total): every header is checked
    // once a second, all in one pass that only reads, so the page lays out once; a header whose content did not
    // change since its last fit is left as it is.
    const entry = { header, fit };
    fitChecks.add(entry);
    if (fitChecks.size === 1) fitTimer = setInterval(checkFits, 1000);
    return () => {
      observer.disconnect();
      memo.current.watch?.disconnect();
      memo.current.header = null;
      fitChecks.delete(entry);
      if (fitChecks.size === 0 && fitTimer !== null) {
        clearInterval(fitTimer);
        fitTimer = null;
      }
    };
    // `fit` only reads the ref.
  }, []);
}

/** The help of a panel with the parts every help popover shares (the subtitle, the glossary link, the keys). */
export function usePanelHelpContent(panelId: string, name: string): HelpContent {
  const { t, lang } = useI18n();
  const { help, terms, failed } = usePanelHelp(panelId, name, lang);
  return {
    ...help,
    // A help that could not be loaded says so instead of showing only its title.
    sections: failed ? [{ heading: t("help.failed.heading"), text: t("help.failed.text"), note: true }] : help.sections,
    subtitle: t("help.subtitle"),
    closeLabel: t("help.close"),
    terms: terms.map((term) => ({ ...term, onSelect: () => useUi.getState().openGlossaryAt(term.id) })),
    termsHeading: t("help.inGlossary"),
    links: [{ label: t("help.openGlossary"), onSelect: () => useUi.getState().requestGlossary() }],
    hint: (
      <>
        <Kbd>?</Kbd> {t("help.toggle")} · <Kbd>Esc</Kbd>
      </>
    ),
  };
}

/** Opens and closes the help of a panel: its «?» and the `?` key when the panel is the active one. */
export function useHelpToggle(panelId: string): [boolean, (open: boolean) => void] {
  const [helpOpen, setHelpOpen] = useState(false);
  const helpRequest = useUi((state) => state.helpRequest);
  const seen = useRef(helpRequest?.nonce ?? 0);
  useEffect(() => {
    if (!helpRequest || helpRequest.nonce === seen.current) return;
    seen.current = helpRequest.nonce;
    if (helpRequest.panelId === panelId) setHelpOpen((open) => !open);
  }, [helpRequest, panelId]);
  return [helpOpen, setHelpOpen];
}

/**
 * The frame of a panel: header (title, source badge, subtitle, key, its controls, the help and «take out to a
 * window»), body and footer (status). Every panel is an instance of this one component, so the anatomy of a
 * panel changes in a single place. In tabs or in a floating window the dock header carries the title.
 */
export function PanelFrame({ panelId, title, subtitle, legend, toolbar, status, strip, bodyRef, requires, bare, instant, children }: PanelFrameProps): ReactElement {
  const t = useI18n((state) => state.t);
  const name = t(title);
  const content = usePanelHelpContent(panelId, name);
  const store = useContext(FeedStoreContext);
  const dock = useContext(DockContext);
  const placement = usePlacement();
  const [helpOpen, setHelpOpen] = useHelpToggle(panelId);
  const paused = useApp((state) => state.status === "paused");
  const atInstant = useInstant((state) => instant === true && state.tNs !== null);
  const headerRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  useHeaderFit(headerRef);
  useHeaderFit(footerRef);

  const missing = store ? missingCaps(store.feed, requires) : [];
  const showTitle = placement === "alone" || placement === "free";
  return (
    <section className={`ml-panel ml-panel--${placement}`} aria-label={name} data-testid={`panel-${panelId}`}>
      <div className="ml-panel__header" ref={headerRef} hidden={bare}>
        {showTitle && <h2 className="ml-panel__title">{name}</h2>}
        {placement !== "embedded" && (
          <span className="ml-panel__badge-slot" data-collapse="1">
            <SourceBadge />
          </span>
        )}
        {atInstant && placement !== "embedded" && <InstantBadge store={store} />}
        {paused && !atInstant && placement !== "embedded" && (
          <span className="ml-panel__frozen" data-collapse="0" data-testid="panel-frozen">
            <PauseIcon size={9} />
            {t("panel.frozen")}
          </span>
        )}
        {subtitle !== undefined && (
          <span className="ml-panel__subtitle" data-collapse="2">
            {subtitle}
          </span>
        )}
        {legend !== undefined && (
          <span className="ml-panel__legend" data-collapse="3">
            {legend}
          </span>
        )}
        <span className="ml-panel__spacer" />
        {toolbar}
        <HelpButton label={t("panel.helpOf", { panel: name })} content={content} open={helpOpen} onOpenChange={setHelpOpen} />
        {dock && placement === "floating" && (
          <IconButton label={t("panel.dockBack", { panel: name })} onClick={() => useDock.getState().requestDock(panelId)} testId="panel-dock">
            <DockBackIcon />
          </IconButton>
        )}
        {dock && (placement === "alone" || placement === "tabs") && (
          <IconButton label={t("panel.popOut", { panel: name })} onClick={() => floatPanel(dock)} testId="panel-popout">
            <PopOutIcon />
          </IconButton>
        )}
      </div>
      <div className="ml-panel__body" ref={bodyRef}>
        {children}
        {atInstant && placement !== "embedded" && <InstantCorner store={store} />}
        {atInstant && store && <InstantOutside store={store} />}
        {missing.length > 0 && store && (
          <p className="ml-panel__message" data-testid="panel-unavailable">
            {t("panel.unavailable", {
              source: store.feed.label,
              what: missing.map((cap) => t(`caps.${cap}`)).join(", "),
            })}
          </p>
        )}
      </div>
      {strip}
      {status !== undefined && (
        <div className="ml-panel__footer" ref={footerRef}>
          {status}
        </div>
      )}
    </section>
  );
}

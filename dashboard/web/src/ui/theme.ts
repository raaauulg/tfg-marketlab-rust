// The design tokens as the canvas and WebGL renderers need them: resolved colours, numbers and ramps.
// Every value lives in `tokens.css`; this module only reads it.

export interface Theme {
  plane: string;
  /** Sunken surface: the plot area of every chart, fields. */
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  ink1: string;
  ink2: string;
  ink3: string;
  grid: string;
  axis: string;
  border: string;
  borderStrong: string;
  accent: string;
  /** Text and thin marks in the accent hue. */
  accentInk: string;
  /** The accent as a faint wash over a plot (the visible window of the rewinder). */
  accentFaint: string;
  scrim: string;
  sideBid: string;
  sideAsk: string;
  sideMid: string;
  sideBidStrong: string;
  sideAskStrong: string;
  sideBidWash: string;
  sideAskWash: string;
  sideBidBar: string;
  sideAskBar: string;
  seriesMid: string;
  seriesReference: string;
  seriesA: string;
  seriesB: string;
  /** A single series of a chart, the muted series of a sparkline, and the wash under a single series. */
  seriesSingle: string;
  seriesMuted: string;
  seriesArea: string;
  markWarmup: string;
  markGap: string;
  markClosed: string;
  markFlag: string;
  markFlagLine: string;
  markFlagSpan: string;
  markAlertLine: string;
  markAlertSpan: string;
  statusGood: string;
  statusWarning: string;
  statusSerious: string;
  statusCritical: string;
  /** Colours of the agent families in their fixed order (`FAMILIES`), and the same as bar fills. */
  families: string[];
  familyBars: string[];
  /** Bars of liquidity with no family, and of the initial liquidity of the exchange. */
  ownerOtherBar: string;
  ownerSeededBar: string;
  flash: string;
  hover: string;
  crosshair: string;
  crosshairBand: string;
  fontFamily: string;
  /** Sequential ramps of the heat map, dark to light. */
  heatBid: string[];
  heatAsk: string[];
  /** Categorical slots, in their fixed order. */
  categorical: string[];
  /** Type sizes and weights: 10 px for axes and meta, 11 px for body and cells, 12 and 13 px for names. */
  textXs: number;
  textSm: number;
  textMd: number;
  textLg: number;
  textXl: number;
  weightRegular: number;
  weightMedium: number;
  weightBold: number;
  radius: number;
  radiusLg: number;
  /** Spacing steps, in CSS pixels. */
  space1: number;
  space2: number;
  space3: number;
  space4: number;
  space5: number;
  space6: number;
  hairline: number;
  /** Gap between the cards of «Libro protagonista». */
  cardGap: number;
  /** Width of the scale column of the lanes and height of a panel header. */
  laneScaleWidth: number;
  laneLabelWidth: number;
  laneHeight: number;
  laneHeightCompact: number;
  laneFlowHeight: number;
  laneFlowHeightCompact: number;
  laneEventsHeight: number;
  laneEventsHeightCompact: number;
  laneAxisHeight: number;
  laneBookMin: number;
  lanePriceMin: number;
  drawerBarHeight: number;
  drawerOpenHeight: number;
  rewinderWarmWidth: number;
  panelHeaderHeight: number;
  tileRowHeight: number;
  ladderCumWidth: number;
  focusNowWidth: number;
  focusCumWidth: number;
  focusPriceWidth: number;
  tapeTimeWidth: number;
  tapePriceWidth: number;
  tapeQtyWidth: number;
  tapeArrowWidth: number;
  swatchDot: number;
  ladderPriceWidth: number;
  ladderBandHeight: number;
  /** Sizes inside the canvases, in CSS pixels. */
  rowHeight: number;
  tableHeaderHeight: number;
  axisWidth: number;
  axisWidthNarrow: number;
  axisHeight: number;
  tickSize: number;
  /** Marks. */
  lineWidth: number;
  markerSize: number;
  ringWidth: number;
  candlePitch: number;
  /** Dotted line: dash and gap, in CSS pixels. */
  dotDash: number;
  dotGap: number;
  flagWidth: number;
  flagHeight: number;
  iconSize: number;
  /** Motion, in milliseconds; 0 when the user asked for reduced motion. */
  flashMs: number;
  easeMs: number;
}

const COLOURS = {
  plane: "--plane",
  surface0: "--surface-0",
  surface1: "--surface-1",
  surface2: "--surface-2",
  surface3: "--surface-3",
  ink1: "--ink-1",
  ink2: "--ink-2",
  ink3: "--ink-3",
  grid: "--grid",
  axis: "--axis",
  border: "--border",
  borderStrong: "--border-strong",
  accent: "--accent",
  accentFaint: "--accent-faint",
  accentInk: "--accent-ink",
  scrim: "--scrim",
  sideBid: "--side-bid",
  sideAsk: "--side-ask",
  sideMid: "--side-mid",
  sideBidStrong: "--side-bid-strong",
  sideAskStrong: "--side-ask-strong",
  sideBidWash: "--side-bid-wash",
  sideAskWash: "--side-ask-wash",
  sideBidBar: "--side-bid-bar",
  sideAskBar: "--side-ask-bar",
  seriesMid: "--series-mid",
  seriesReference: "--series-reference",
  markWarmup: "--mark-warmup",
  markGap: "--mark-gap",
  markClosed: "--mark-closed",
  markFlag: "--mark-flag",
  markFlagLine: "--mark-flag-line",
  markFlagSpan: "--mark-flag-span",
  markAlertLine: "--mark-alert-line",
  markAlertSpan: "--mark-alert-span",
  seriesSingle: "--series-single",
  seriesMuted: "--series-muted",
  seriesArea: "--series-area",
  statusGood: "--status-good",
  statusWarning: "--status-warning",
  statusSerious: "--status-serious",
  statusCritical: "--status-critical",
  seriesA: "--series-a",
  seriesB: "--series-b",
  flash: "--flash",
  hover: "--hover",
  crosshair: "--crosshair",
  crosshairBand: "--crosshair-band",
  fontFamily: "--font-sans",
} as const;

const NUMBERS = {
  textXs: "--text-xs",
  textSm: "--text-sm",
  textMd: "--text-md",
  textLg: "--text-lg",
  textXl: "--text-xl",
  weightRegular: "--weight-regular",
  weightMedium: "--weight-medium",
  weightBold: "--weight-bold",
  radius: "--radius",
  radiusLg: "--radius-lg",
  space1: "--space-1",
  space2: "--space-2",
  space3: "--space-3",
  space4: "--space-4",
  space5: "--space-5",
  space6: "--space-6",
  hairline: "--hairline",
  cardGap: "--card-gap",
  laneScaleWidth: "--lane-scale-w",
  laneLabelWidth: "--lane-label-w",
  laneHeight: "--lane-h",
  laneHeightCompact: "--lane-h-compact",
  laneFlowHeight: "--lane-flow-h",
  laneFlowHeightCompact: "--lane-flow-h-compact",
  laneEventsHeight: "--lane-events-h",
  laneEventsHeightCompact: "--lane-events-h-compact",
  laneAxisHeight: "--lane-axis-h",
  laneBookMin: "--lane-book-min",
  lanePriceMin: "--lane-price-min",
  drawerBarHeight: "--drawer-bar-h",
  drawerOpenHeight: "--drawer-open-h",
  rewinderWarmWidth: "--rewinder-warm-w",
  panelHeaderHeight: "--panel-header-h",
  tileRowHeight: "--tile-row-h",
  ladderCumWidth: "--ladder-cum-w",
  focusNowWidth: "--focus-now-w",
  focusCumWidth: "--focus-cum-w",
  focusPriceWidth: "--focus-price-w",
  tapeTimeWidth: "--tape-time-w",
  tapePriceWidth: "--tape-price-w",
  tapeQtyWidth: "--tape-qty-w",
  tapeArrowWidth: "--tape-arrow-w",
  swatchDot: "--swatch-dot",
  ladderPriceWidth: "--ladder-price-w",
  ladderBandHeight: "--ladder-band-h",
  rowHeight: "--row-h",
  tableHeaderHeight: "--table-header-h",
  axisWidth: "--axis-w",
  axisWidthNarrow: "--axis-w-narrow",
  axisHeight: "--axis-h",
  tickSize: "--tick-size",
  lineWidth: "--mark-line",
  markerSize: "--mark-marker",
  ringWidth: "--mark-ring",
  candlePitch: "--mark-candle-pitch",
  dotDash: "--mark-dot",
  dotGap: "--mark-dot-gap",
  flagWidth: "--mark-flag-w",
  flagHeight: "--mark-flag-h",
  iconSize: "--mark-icon",
  flashMs: "--motion-flash",
  easeMs: "--motion-ease",
} as const;

let cached: Theme | null = null;
let cachedKey = "";
const listeners = new Set<(theme: Theme) => void>();
let watching = false;

/** Family token suffixes in the order of `FAMILIES` (background, makers, noise, perp, own). */
const FAMILY_TOKENS = ["1", "2", "3", "4", "own"];

function compute(): Theme {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string): string => style.getPropertyValue(name).trim();
  const series = (prefix: string): string[] => {
    const out: string[] = [];
    for (let i = 1; ; i++) {
      const value = read(`${prefix}-${i}`);
      if (value === "") return out;
      out.push(value);
    }
  };
  const theme = {
    heatBid: series("--heat-bid"),
    heatAsk: series("--heat-ask"),
    categorical: series("--cat"),
    families: FAMILY_TOKENS.map((id) => read(`--fam-${id}`)),
    familyBars: FAMILY_TOKENS.map((id) => read(`--fam-${id}-bar`)),
    ownerOtherBar: read("--owner-other-bar"),
    ownerSeededBar: read("--owner-seeded-bar"),
  } as Theme;
  for (const key of Object.keys(COLOURS) as Array<keyof typeof COLOURS>) theme[key] = read(COLOURS[key]);
  for (const key of Object.keys(NUMBERS) as Array<keyof typeof NUMBERS>) theme[key] = Number.parseFloat(read(NUMBERS[key])) || 0;
  return theme;
}

/**
 * Reads the tokens from the document. The result is cached until the tokens change: a new value on the root
 * element, another stylesheet, or the "reduce motion" setting of the system (see `onThemeChange`).
 */
export function readTheme(): Theme {
  if (cached) return cached;
  cached = compute();
  cachedKey = JSON.stringify(cached);
  watch();
  return cached;
}

/** Reads the tokens again and tells the listeners when something changed. */
export function refreshTheme(): void {
  if (typeof document === "undefined") return;
  const next = compute();
  const key = JSON.stringify(next);
  if (key === cachedKey) return;
  cached = next;
  cachedKey = key;
  for (const listener of listeners) listener(next);
}

/**
 * Calls `listener` with the new theme whenever the tokens change while the page is open; returns the
 * function that stops it. Renderers re-read their colours and sizes and repaint.
 */
export function onThemeChange(listener: (theme: Theme) => void): () => void {
  listeners.add(listener);
  watch();
  return () => listeners.delete(listener);
}

function watch(): void {
  if (watching || typeof window === "undefined" || typeof document === "undefined") return;
  watching = true;
  let scheduled = false;
  const later = (): void => {
    if (scheduled) return;
    scheduled = true;
    // Let a burst of changes settle (a stylesheet swapped, several properties set) and read once.
    requestAnimationFrame(() => {
      scheduled = false;
      refreshTheme();
    });
  };
  window.matchMedia?.("(prefers-reduced-motion: reduce)").addEventListener?.("change", later);
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(later).observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class", "data-theme", "data-scheme"] });
    new MutationObserver(later).observe(document.head, { childList: true, subtree: true, characterData: true });
  }
}

/** CSS font shorthand in the interface typeface, for canvas text; by default the size of axes and meta. */
export function canvasFont(theme: Theme, sizePx: number = theme.textXs, weight: number = theme.weightRegular): string {
  return `${weight} ${sizePx}px ${theme.fontFamily}`;
}

/** Parses `#rrggbb` into its three channels, 0 to 255. */
export function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16)) as [number, number, number];
}

/**
 * Builds a 256-entry RGBA lookup table: entry 0 is the surface, and the rest runs from the surface into the
 * ramp, so "nothing" recedes into the background instead of showing as a dark block.
 */
export function buildRampLut(surface: string, ramp: readonly string[]): Uint8Array {
  const stops = [hexToRgb(surface), ...ramp.map(hexToRgb)];
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (stops.length - 1);
    const lo = Math.min(stops.length - 2, Math.floor(x));
    const f = x - lo;
    for (let c = 0; c < 3; c++) lut[i * 4 + c] = Math.round(stops[lo][c] + (stops[lo + 1][c] - stops[lo][c]) * f);
    lut[i * 4 + 3] = 255;
  }
  return lut;
}

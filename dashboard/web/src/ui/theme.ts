// The design tokens as the canvas and WebGL renderers need them: resolved colours, numbers and ramps.
// Every value lives in `tokens.css`; this module only reads it.

export interface Theme {
  plane: string;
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
  seriesReference: string;
  seriesA: string;
  seriesB: string;
  flash: string;
  hover: string;
  crosshair: string;
  fontFamily: string;
  /** Sequential ramps of the heat map, dark to light. */
  heatBid: string[];
  heatAsk: string[];
  /** Categorical slots, in their fixed order. */
  categorical: string[];
  /** Type sizes and weights. */
  textSm: number;
  textMd: number;
  weightRegular: number;
  weightMedium: number;
  /** Spacing steps, in CSS pixels. */
  space1: number;
  space2: number;
  space3: number;
  space4: number;
  space5: number;
  hairline: number;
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
  /** Motion, in milliseconds; 0 when the user asked for reduced motion. */
  flashMs: number;
  easeMs: number;
}

const COLOURS = {
  plane: "--plane",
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
  seriesReference: "--series-reference",
  seriesA: "--series-a",
  seriesB: "--series-b",
  flash: "--flash",
  hover: "--hover",
  crosshair: "--crosshair",
  fontFamily: "--font-sans",
} as const;

const NUMBERS = {
  textSm: "--text-sm",
  textMd: "--text-md",
  weightRegular: "--weight-regular",
  weightMedium: "--weight-medium",
  space1: "--space-1",
  space2: "--space-2",
  space3: "--space-3",
  space4: "--space-4",
  space5: "--space-5",
  hairline: "--hairline",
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
  flashMs: "--motion-flash",
  easeMs: "--motion-ease",
} as const;

let cached: Theme | null = null;

/** Reads the tokens from the document. The result is cached: there is a single theme. */
export function readTheme(): Theme {
  if (cached) return cached;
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
  const theme = { heatBid: series("--heat-bid"), heatAsk: series("--heat-ask"), categorical: series("--cat") } as Theme;
  for (const key of Object.keys(COLOURS) as Array<keyof typeof COLOURS>) theme[key] = read(COLOURS[key]);
  for (const key of Object.keys(NUMBERS) as Array<keyof typeof NUMBERS>) theme[key] = Number.parseFloat(read(NUMBERS[key])) || 0;
  cached = theme;
  return theme;
}

/** CSS font shorthand in the interface typeface, for canvas text. */
export function canvasFont(theme: Theme, sizePx: number = theme.textSm, weight: number = theme.weightRegular): string {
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

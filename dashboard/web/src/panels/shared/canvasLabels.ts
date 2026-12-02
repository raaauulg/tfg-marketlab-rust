// A register of the text the renderers paint on their canvases, for the overflow checker (`e2e/overflow.mjs`):
// text on a canvas is invisible to the DOM, so the checker reads these boxes to find labels that overlap each
// other or the text of the page (a legend, a menu). It is on in development and with `?labels=1` in the
// address; otherwise every call returns at once.
//
//   window.__mlCanvasLabels()  →  [{ text, source, left, top, width, height }]  (viewport CSS pixels)

/** A box of painted text, in CSS pixels relative to the top left corner of its canvas. */
export interface CanvasLabel {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Painted on an opaque plate over what is below (the flag of the cursor on an axis): it hides, not overlaps. */
  cover?: boolean;
  /** The part of the canvas the text must stay inside (the plot area, for the labels of the marks); the whole canvas by default. */
  within?: { x: number; y: number; width: number; height: number };
}

export interface PlacedCanvasLabel {
  text: string;
  /** What painted it (`marks`, `heatmap.scale`, …). */
  source: string;
  /** `data-testid` of the panel the canvas belongs to (`panel-heatmap`, …), or "". */
  panel: string;
  left: number;
  top: number;
  width: number;
  height: number;
  cover?: boolean;
  /** The box of the canvas, which the text must stay inside. */
  clip: { left: number; top: number; right: number; bottom: number };
}

declare global {
  interface Window {
    __mlCanvasLabels?: () => PlacedCanvasLabel[];
  }
}

function enabled(): boolean {
  if (typeof window === "undefined") return false;
  if (import.meta.env?.DEV) return true;
  try {
    return new URLSearchParams(window.location.search).get("labels") === "1";
  } catch {
    return false;
  }
}

export const canvasLabelsEnabled = enabled();

const registry = new Map<HTMLCanvasElement, Map<string, CanvasLabel[]>>();

/** Replaces the labels a source painted on a canvas (call it once per paint, with all of them). */
export function setCanvasLabels(canvas: HTMLCanvasElement, source: string, labels: CanvasLabel[]): void {
  if (!canvasLabelsEnabled) return;
  let bySource = registry.get(canvas);
  if (!bySource) registry.set(canvas, (bySource = new Map()));
  bySource.set(source, labels);
}

/** Every label of the canvases still in the page, in viewport coordinates. */
export function placedCanvasLabels(): PlacedCanvasLabel[] {
  const out: PlacedCanvasLabel[] = [];
  for (const [canvas, bySource] of registry) {
    if (!canvas.isConnected) {
      registry.delete(canvas);
      continue;
    }
    const box = canvas.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    const panel = canvas.closest<HTMLElement>("[data-testid^='panel-']")?.dataset.testid ?? "";
    for (const [source, labels] of bySource) {
      for (const label of labels) {
        out.push({
          text: label.text,
          source,
          panel,
          left: box.left + label.x,
          top: box.top + label.y,
          width: label.width,
          height: label.height,
          ...(label.cover ? { cover: true } : {}),
          clip: label.within
            ? { left: box.left + label.within.x, top: box.top + label.within.y, right: box.left + label.within.x + label.within.width, bottom: box.top + label.within.y + label.within.height }
            : { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
        });
      }
    }
  }
  return out;
}

if (canvasLabelsEnabled) window.__mlCanvasLabels = placedCanvasLabels;

import type { ReactElement } from "react";

/** How a legend swatch mirrors its mark, and which token colours it. */
export type SwatchShape = "area" | "line" | "dot" | "square" | "ramp";
export type SwatchColour =
  | "bid"
  | "ask"
  | "bid-strong"
  | "ask-strong"
  | "ink"
  | "ink-2"
  | "muted"
  | "dotted"
  | "heat-bid"
  | "heat-ask"
  | "fam-1"
  | "fam-2"
  | "fam-3"
  | "fam-4"
  | "fam-own"
  | "owner-other"
  | "owner-seeded"
  | "other";

export interface LegendItem {
  shape: SwatchShape;
  colour: SwatchColour;
  label: string;
}

/** Identity legend. Names stay in text ink; the swatch carries the colour. */
export function Legend({
  items,
  side = "left",
  edge = "top",
}: {
  items: readonly LegendItem[];
  side?: "left" | "right";
  /**
   * Over the content at its top or bottom, as a strip of its own below it (`PanelFrame.strip`), or as a row
   * of items in the header of the panel (`PanelFrame.legend`).
   */
  edge?: "top" | "bottom" | "strip" | "header";
}): ReactElement {
  return (
    <span className={`ml-legend ml-legend--${side} ml-legend--${edge}`}>
      {items.map((item) => (
        <span className="ml-legend__item" key={item.label}>
          <span className={`ml-legend__swatch ml-legend__swatch--${item.shape} ml-legend__swatch--${item.colour}`} />
          {item.label}
        </span>
      ))}
    </span>
  );
}

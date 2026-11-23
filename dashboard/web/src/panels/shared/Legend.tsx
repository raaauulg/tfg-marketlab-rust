import type { ReactElement } from "react";

/** How a legend swatch mirrors its mark, and which token colours it. */
export type SwatchShape = "area" | "line" | "dot";
export type SwatchColour = "bid" | "ask" | "bid-strong" | "ask-strong" | "ink" | "heat-bid" | "heat-ask";

export interface LegendItem {
  shape: SwatchShape;
  colour: SwatchColour;
  label: string;
}

/** Identity legend laid over a chart. Names stay in text ink; the swatch carries the colour. */
export function Legend({ items, side = "left" }: { items: readonly LegendItem[]; side?: "left" | "right" }): ReactElement {
  return (
    <div className={`ml-legend ml-legend--${side}`}>
      {items.map((item) => (
        <span className="ml-legend__item" key={item.label}>
          <span className={`ml-legend__swatch ml-legend__swatch--${item.shape} ml-legend__swatch--${item.colour}`} />
          {item.label}
        </span>
      ))}
    </div>
  );
}

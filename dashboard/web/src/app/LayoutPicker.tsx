// «Disposición»: the picker of the three layouts of the market screen. Each option shows a thumbnail of the
// arrangement, its name, what it is and what it is for, and its shortcut (Alt 1–3).

import { Popover } from "radix-ui";
import { useState, type ReactElement } from "react";
import { useI18n, type MessageKey } from "../i18n";
import { ChevronIcon, GoodIcon, InfoIcon, readTheme } from "../ui";
import { useLayoutChoice } from "../workspace/layoutChoice";
import { MARKET_LAYOUT_IDS, MARKET_LAYOUTS, type MarketLayoutId } from "../workspace/layouts";

/** A box of a thumbnail, in percent of the thumbnail, and the role that colours it. */
type Box = [left: number, top: number, width: number, height: number, role?: "panel" | "bar" | "ask" | "bid" | "accent" | "ink"];

/** Thumbnails of the design's picker: where the parts of each layout sit. */
const THUMBNAILS: Record<MarketLayoutId, readonly Box[]> = {
  "terminal-denso": [
    [2, 4, 96, 8, "bar"], [2, 15, 20, 40], [2, 15, 20, 19, "ask"], [2, 36, 20, 19, "bid"], [24, 15, 55, 40], [24, 15, 55, 20, "ask"],
    [24, 35, 55, 20, "bid"], [81, 15, 17, 13, "accent"], [81, 30, 17, 25], [2, 58, 20, 16], [24, 58, 18, 16], [44, 58, 17, 16],
    [63, 58, 16, 16], [81, 58, 17, 16], [2, 77, 24, 19], [28, 77, 25, 19], [55, 77, 24, 19], [81, 77, 17, 19],
  ],
  "libro-protagonista": [
    [2, 4, 64, 72], [2, 10, 30, 33, "ask"], [2, 43, 30, 33, "bid"], [34, 10, 16, 33, "ask"], [34, 43, 16, 33, "bid"], [52, 10, 14, 66, "bar"],
    [68, 4, 30, 32], [68, 38, 30, 8], [68, 47, 30, 8], [68, 56, 30, 8], [68, 65, 30, 8], [68, 76, 30, 20], [2, 79, 64, 17],
  ],
  "linea-de-tiempo": [
    [2, 4, 12, 74], [16, 4, 62, 30], [16, 4, 62, 15, "ask"], [16, 19, 62, 15, "bid"], [16, 36, 62, 8], [16, 46, 62, 6], [16, 54, 62, 6],
    [16, 62, 62, 6], [16, 70, 62, 8], [80, 4, 18, 44], [80, 4, 18, 22, "ask"], [80, 26, 18, 22, "bid"], [80, 50, 18, 46], [2, 82, 76, 14, "bar"],
    [40, 4, 0.8, 74, "ink"],
  ],
};

const TEXTS: Record<MarketLayoutId, { letter: string; description: MessageKey; purpose: MessageKey }> = {
  "terminal-denso": { letter: "A", description: "layout.terminalDenso.description", purpose: "layout.terminalDenso.purpose" },
  "libro-protagonista": { letter: "B", description: "layout.libroProtagonista.description", purpose: "layout.libroProtagonista.purpose" },
  "linea-de-tiempo": { letter: "C", description: "layout.lineaDeTiempo.description", purpose: "layout.lineaDeTiempo.purpose" },
};

function Thumbnail({ id }: { id: MarketLayoutId }): ReactElement {
  return (
    <span className="ml-layout-option__thumb" aria-hidden="true">
      {THUMBNAILS[id].map(([left, top, width, height, role = "panel"], i) => (
        <span
          key={i}
          className={`ml-layout-option__box ml-layout-option__box--${role}`}
          style={{ left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` }}
        />
      ))}
    </span>
  );
}

export function LayoutPicker(): ReactElement {
  const t = useI18n((state) => state.t);
  const current = useLayoutChoice((state) => state.market);
  const setLayout = useLayoutChoice((state) => state.setMarket);
  const [open, setOpen] = useState(false);
  const theme = readTheme();
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button type="button" className="ml-bar-select" aria-label={t("layout.pickerLabel")} title={t("layout.pickerLabel")} data-testid="layout">
          <span className="ml-muted" data-collapse="3">
            {t("layout.label")}
          </span>
          <span className="ml-bar-select__value">{t(MARKET_LAYOUTS.get(current)!.label)}</span>
          <ChevronIcon size={10} className="ml-muted" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-layout-picker" side="bottom" align="end" sideOffset={theme.space3} collisionPadding={theme.space4} data-testid="layout-picker">
          <div className="ml-layout-picker__head">
            <span className="ml-layout-picker__title">{t("layout.pickerTitle")}</span>
            <span className="ml-muted">{t("layout.pickerSubtitle")}</span>
          </div>
          <div role="listbox" aria-label={t("layout.pickerTitle")} className="ml-layout-picker__list">
            {MARKET_LAYOUT_IDS.map((id, index) => {
              const selected = id === current;
              const text = TEXTS[id];
              return (
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  key={id}
                  className="ml-layout-option"
                  onClick={() => {
                    setLayout(id);
                    setOpen(false);
                  }}
                  data-testid={`layout-option-${id}`}
                >
                  <Thumbnail id={id} />
                  <span className="ml-layout-option__text">
                    <span className="ml-layout-option__name">
                      <span className="ml-layout-option__letter">{text.letter}</span>
                      <span className="ml-layout-option__label">{t(MARKET_LAYOUTS.get(id)!.label)}</span>
                      {selected && (
                        <span className="ml-layout-option__current">
                          <GoodIcon size={11} />
                          {t("layout.inUse")}
                        </span>
                      )}
                    </span>
                    <span className="ml-layout-option__description" data-multiline="">
                      {t(text.description)}
                    </span>
                    <span className="ml-layout-option__purpose" data-multiline="">
                      {t(text.purpose)}
                    </span>
                  </span>
                  <kbd className="ml-kbd ml-layout-option__key">{t("layout.shortcut", { n: index + 1 })}</kbd>
                </button>
              );
            })}
          </div>
          <div className="ml-layout-picker__foot">
            <InfoIcon size={12} />
            <span data-multiline="">{t("layout.pickerNote")}</span>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

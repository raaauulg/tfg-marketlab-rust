import { useEffect, useMemo, useState, type ReactElement } from "react";
import { FAMILIES } from "../../core/agents/families";
import { useI18n } from "../../i18n";
import { Button, Select, TargetIcon } from "../../ui";
import { useFeedStore, usePolled } from "../shared/context";
import { Legend } from "../shared/Legend";
import { instantView, useInstant } from "../shared/instant";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { LadderRenderer, type LadderColouring, type LadderLabels } from "./renderer";

/** Row sizes offered, in ticks. */
const GROUPS = [1, 10, 100, 1000];

function LadderPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [group, setGroup] = useState(1);
  const [centered, setCentered] = useState(true);
  const hasOwners = store.agents !== null && store.feed.caps?.groups !== false;
  const [colouring, setColouring] = useState<LadderColouring>("side");
  const labels = useMemo<LadderLabels>(
    () => ({
      cumBid: t("panel.ladder.col.cumBid", { unit: t("unit.base") }),
      bid: t("panel.ladder.col.bid", { unit: t("unit.base") }),
      price: t("panel.ladder.col.price", { unit: t("unit.quote") }),
      ask: t("panel.ladder.col.ask", { unit: t("unit.base") }),
      cumAsk: t("panel.ladder.col.cumAsk", { unit: t("unit.base") }),
      mid: t("panel.ladder.mid"),
      spread: t("panel.ladder.spread"),
      quote: t("unit.quote"),
      ticks: (n: number) => t(n === 1 ? "panel.ladder.tick" : "panel.ladder.ticks", { n: fmt.integer(n) }),
    }),
    [t, fmt],
  );
  const { containerRef, renderer } = useRenderer(
    (container) => new LadderRenderer(container, store, fmt, labels, { onCenterChange: setCentered }),
    [store],
  );
  useEffect(() => renderer?.setI18n(fmt, labels), [renderer, fmt, labels]);
  useEffect(() => renderer?.setGroup(group), [renderer, group]);
  useEffect(() => renderer?.setCentered(centered), [renderer, centered]);
  useEffect(() => renderer?.setColouring(colouring), [renderer, colouring]);
  const ownersSeen = usePolled(() => (store.agents?.owners.size ?? 0) > 0);

  // The levels of the book shown: now, or at the fixed instant.
  const instant = useInstant((state) => state.tNs);
  const readLevels = (): string => {
    const view = instantView(store, instant);
    const book = view.kind === "live" ? store.book : view.kind === "at" ? view.book : null;
    return book ? `${book.bids.length}|${book.asks.length}` : "";
  };
  const polled = usePolled(readLevels);
  const levels = instant === null ? polled : readLevels();
  const [bids, asks] = levels ? levels.split("|").map(Number) : [Number.NaN, Number.NaN];
  const tick = store.feed.tick_size;
  const options = GROUPS.map((ticks) => ({
    value: ticks,
    label: fmt.fixed(ticks * tick, Math.max(0, Math.round(-Math.log10(ticks * tick)))),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      subtitle={t("panel.ladder.subtitle")}
      bodyRef={containerRef}
      instant
      status={
        <>
          <Select<number> label={t("panel.ladder.group")} prefix={t("panel.ladder.group")} value={group} options={options} onChange={setGroup} testId="ladder-group" />
          <Button label={t("panel.ladder.center")} icon={<TargetIcon />} pressed={centered} onClick={() => setCentered(!centered)} testId="ladder-center">
            {t("panel.ladder.centered")}
          </Button>
          {hasOwners && (
            <Button
              label={instant === null ? t("panel.ladder.ownerHelp") : t("instant.ladder.ownerLive")}
              disabled={instant !== null}
              pressed={colouring === "owner" && instant === null}
              onClick={() => setColouring(colouring === "owner" ? "side" : "owner")}
              testId="ladder-owner"
            >
              {t("panel.ladder.ownerColour")}
            </Button>
          )}
          <span className="ml-panel__spacer" />
          {bids === bids && (
            <span className="ml-muted" data-collapse="1">
              {t("panel.ladder.levels", { bids: fmt.integer(bids), asks: fmt.integer(asks) })}
            </span>
          )}
        </>
      }
      strip={
        colouring === "owner" &&
        instant === null &&
        ownersSeen && (
          <Legend
            side="right"
            edge="strip"
            items={[
              ...FAMILIES.map((family, i) => ({
                shape: "area" as const,
                colour: (family === "own" ? "fam-own" : `fam-${i + 1}`) as "fam-own",
                label: t(`family.${family}`),
              })),
              { shape: "area" as const, colour: "owner-seeded" as const, label: t("family.seeded") },
              { shape: "area" as const, colour: "owner-other" as const, label: t("family.other") },
            ]}
          />
        )
      }
    />
  );
}

const plugin: PanelPlugin = {
  id: "ladder",
  title: "panel.ladder.title",
  Component: LadderPanel,
};

export default plugin;

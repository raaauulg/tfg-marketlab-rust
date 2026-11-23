import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Button, Field, Segmented, TargetIcon } from "../../ui";
import { useFeedStore, usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { FAMILIES } from "../../core/agents/families";
import { Legend } from "../shared/Legend";
import { LadderRenderer, type LadderColouring, type LadderLabels } from "./renderer";

/** Row sizes offered, in ticks. */
const GROUPS = [1, 10, 100, 1000];

function LadderPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [group, setGroup] = useState(1);
  const [centered, setCentered] = useState(true);
  const hasOwners = store.agents !== null && store.feed.caps?.groups !== false;
  const [colouring, setColouring] = useState<LadderColouring>(hasOwners ? "owner" : "side");
  const labels = useMemo<LadderLabels>(
    () => ({
      cumBid: t("panel.ladder.col.cumBid", { unit: t("unit.base") }),
      bid: t("panel.ladder.col.bid", { unit: t("unit.base") }),
      price: t("panel.ladder.col.price", { unit: t("unit.quote") }),
      ask: t("panel.ladder.col.ask", { unit: t("unit.base") }),
      cumAsk: t("panel.ladder.col.cumAsk", { unit: t("unit.base") }),
    }),
    [t],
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

  const bids = usePolled(() => store.book.bids.length);
  const asks = usePolled(() => store.book.asks.length);
  const tick = store.feed.tick_size;
  const options = GROUPS.map((ticks) => ({
    value: ticks,
    label: fmt.fixed(ticks * tick, Math.max(0, Math.round(-Math.log10(ticks * tick)))),
  }));

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      status={t("panel.ladder.levels", { bids: fmt.integer(bids), asks: fmt.integer(asks) })}
      toolbar={
        <>
          <Field label={t("panel.ladder.group")}>
            <Segmented<number> label={t("panel.ladder.group")} value={group} options={options} onChange={setGroup} />
          </Field>
          <Button label={t("panel.ladder.center")} icon={<TargetIcon />} pressed={centered} onClick={() => setCentered(!centered)} />
          {hasOwners && (
            <Field label={t("panel.ladder.colour")}>
              <Segmented<LadderColouring>
                label={t("panel.ladder.ownerHelp")}
                value={colouring}
                options={[
                  { value: "side", label: t("panel.ladder.colour.side") },
                  { value: "owner", label: t("panel.ladder.colour.owner") },
                ]}
                onChange={setColouring}
              />
            </Field>
          )}
        </>
      }
      strip={
        colouring === "owner" &&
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

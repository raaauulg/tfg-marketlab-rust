import { useEffect, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Field, Segmented, Select } from "../../ui";
import { signed, usePoll } from "../flow-by-agent/common";
import { useFeedStore } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { PerpSpotRenderer, type PerpView } from "./renderer";
import "./perp.css";

const WINDOWS_S = [60, 300, 1800] as const;

function PerpSpotPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const [view, setView] = useState<PerpView>("basis");
  const [windowS, setWindowS] = useState<number>(300);
  const { containerRef, renderer } = useRenderer((container) => new PerpSpotRenderer(container, store, t, fmt), [store]);
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setView(view, windowS), [renderer, view, windowS]);
  const summary = usePoll(() => renderer?.summary ?? null, 500);

  const windowLabel = t("time.minutes", { n: windowS / 60 });
  let status: string;
  if (!summary || summary.waiting) status = t("agents.perp.waiting");
  else {
    const basis = t(summary.estimated ? "agents.perp.basisEstimated" : "agents.perp.basisGiven", { ticks: fmt.fixed(summary.basisTicks, summary.estimated ? 1 : 0) });
    status = t("agents.perp.status", {
      now: signed(fmt, summary.nowBp, 2),
      mean: signed(fmt, summary.meanBp, 2),
      window: windowLabel,
      basis,
    });
  }

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={containerRef}
      requires={["reference"]}
      status={<span className="ml-ag-ellipsis" title={status}>{status}</span>}
      toolbar={
        <>
          <Segmented<PerpView>
            label={t("agents.perp.view")}
            value={view}
            options={[
              { value: "basis", label: t("agents.perp.view.basis") },
              { value: "prices", label: t("agents.perp.view.prices") },
            ]}
            onChange={setView}
            testId="perp-view"
          />
          <Field label={t("agents.window")}>
            <Select<number>
              label={t("agents.window")}
              value={windowS}
              options={WINDOWS_S.map((seconds) => ({ value: seconds, label: t("time.minutes", { n: seconds / 60 }) }))}
              onChange={setWindowS}
            />
          </Field>
          {summary?.estimated && (
            <span className="ml-ag-perp__estimated" title={t("agents.perp.estimatedHelp")} data-testid="perp-estimated">
              {t("agents.perp.estimated")}
            </span>
          )}
          <span className="ml-ag-perp__unit">{t(view === "basis" ? "agents.perp.unitBasis" : "agents.perp.unitPrices")}</span>
        </>
      }
    />
  );
}

const plugin: PanelPlugin = {
  id: "perp-spot",
  title: "agents.perp.title",
  Component: PerpSpotPanel,
};

export default plugin;

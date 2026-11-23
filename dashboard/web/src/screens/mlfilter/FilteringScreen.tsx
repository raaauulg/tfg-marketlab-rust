// The Filtrado screen (plan §4.6): can machine learning filter the microstructure signals T3, T4 and T5 into something
// profitable with real fees? Four pre-registered tracks say no; the screen shows why abstaining is optimal, in six
// numbered blocks and a summary by track. A bar chooses the fee table and the environment of the summaries.

import { useState, type ReactElement } from "react";
import type { EnvId, FeeId, MlfilterBlock, XoverBlock } from "../../data/results";
import { useI18n } from "../../i18n";
import { Segmented, Select } from "../../ui";
import { BarGroup, BlockGrid, ChoiceBar, PageHeader, ResultsPage, ResultsScreen } from "../validation/kit/Page";
import { useText, type ResultsData } from "../validation/kit/data";
import { Fig } from "../validation/kit/Block";
import { num, period } from "../validation/kit/format";
import { DislocationBlock } from "./blocks/Dislocation";
import { GrossEdgeBlock } from "./blocks/GrossEdge";
import { ImprovementBlock } from "./blocks/Improvement";
import { NetPnlBlock } from "./blocks/NetPnl";
import { PassiveFillBlock } from "./blocks/PassiveFill";
import { SummaryBlock } from "./blocks/Summary";
import { TopQuantileBlock } from "./blocks/TopQuantile";
import { abstention, roundTrip, rulesGrossRange } from "./model";
import "./mlfilter.css";

export const FILTERING_DOCUMENTS = [
  "docs/fase2/mlfilter/README.md",
  "docs/fase2/mlfilter/arnes/HARNESS.md",
  "docs/fase2/mlfilter/track*/{DISENO,RESULTS}.md",
  "docs/fase2/mlfilter/track*/tablas/*",
];

export interface FilteringChoice {
  fee: FeeId;
  env: EnvId;
}

export function FilteringBar({ m, choice, onChange }: { m: MlfilterBlock; choice: FilteringChoice; onChange(next: FilteringChoice): void }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const text = useText();
  const e = m.meta.evaluation;
  return (
    <ChoiceBar testId="filter-bar">
      <BarGroup label={t("res.x.bar.fee")}>
        <Segmented<FeeId>
          label={t("res.x.bar.fee")}
          value={choice.fee}
          options={m.meta.fees.map((fee) => ({ value: fee, label: t(`res.x.fee.${fee}` as "res.x.fee.vip9") }))}
          onChange={(fee) => onChange({ ...choice, fee })}
          size="bar"
          testId="filter-fee"
        />
      </BarGroup>
      <span className="ml-res-bar__sep" />
      <BarGroup label={t("res.f.bar.env")}>
        <Select<EnvId>
          label={t("res.f.bar.env")}
          value={choice.env}
          options={m.meta.environments.map((env) => ({ value: env, label: text(`common.env.${env}.name`) }))}
          onChange={(env) => onChange({ ...choice, env })}
          size="bar"
          testId="filter-env"
        />
      </BarGroup>
      <span className="ml-res-bar__spacer" />
      <span className="ml-res-bar__note">
        {t("res.f.bar.note", { bases: `${m.meta.bases.slice(0, -1).join(", ")} ${t("res.and")} ${m.meta.bases[m.meta.bases.length - 1] ?? ""}`, windows: fmt.integer(e.windows), period: period(lang, e.period.from, e.period.to), tracks: fmt.integer(m.meta.tracks.length) })}
      </span>
    </ChoiceBar>
  );
}

function Kpi({ label, value, unit, testId }: { label: string; value: string; unit: string; testId: string }): ReactElement {
  return (
    <div className="ml-f-kpi" data-testid={testId}>
      <span className="ml-f-kpi__label">{label}</span>
      <span className="ml-f-kpi__line">
        <Fig className="ml-f-kpi__value">{value}</Fig>
        <span className="ml-f-kpi__unit">{unit}</span>
      </span>
    </div>
  );
}

function Header({ m, x, choice }: { m: MlfilterBlock; x: XoverBlock; choice: FilteringChoice }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const rt = roundTrip(x, choice.fee);
  const gross = rulesGrossRange(m, choice.env);
  const best = abstention(m);
  const bestValue = best?.pnlR3Vip9[0]?.pnl.value ?? 0;
  const bp = text("common.unit.bp");
  return (
    <PageHeader title={t("res.f.title")} subtitle={text(m.summary.headlineKey)}>
      <div className="ml-f-kpis">
        {rt && (
          <Kpi
            label={t("res.f.kpi.roundTrip", { fee: t(`res.x.fee.${choice.fee}` as "res.x.fee.vip9") })}
            value={num(fmt, rt.takerTaker, 1)}
            unit={t("res.f.kpi.roundTripUnit", { unit: bp })}
            testId="filter-kpi-cost"
          />
        )}
        {gross && (
          <Kpi
            label={t("res.f.kpi.gross")}
            value={gross[0].toFixed(1) === gross[1].toFixed(1) ? num(fmt, gross[0], 1) : `${num(fmt, gross[0], 1)}–${num(fmt, gross[1], 1)}`}
            unit={t("res.f.kpi.grossUnit", { unit: bp, env: choice.env })}
            testId="filter-kpi-gross"
          />
        )}
        {best && (
          <Kpi
            label={t("res.f.kpi.best", { fee: t(`res.x.fee.${m.summary.fee}` as "res.x.fee.vip9") })}
            value={fmt.fixed(bestValue, 0)}
            unit={`${bp} · ${text(best.bestEntryKey)}`}
            testId="filter-kpi-best"
          />
        )}
      </div>
    </PageHeader>
  );
}

export function FilteringPage({ data, choice }: { data: ResultsData; choice: FilteringChoice }): ReactElement {
  const m = data.mlfilter;
  const x = data.xover;
  return (
    <>
      <Header m={m} x={x} choice={choice} />
      <BlockGrid>
        <GrossEdgeBlock m={m} x={x} choice={choice} />
        <TopQuantileBlock m={m} />
        <NetPnlBlock m={m} choice={choice} />
        <ImprovementBlock m={m} choice={choice} />
        <PassiveFillBlock m={m} />
        <DislocationBlock m={m} choice={choice} />
        <SummaryBlock m={m} />
      </BlockGrid>
    </>
  );
}

export function FilteringScreen(): ReactElement {
  const [choice, setChoice] = useState<FilteringChoice>({ fee: "vip9", env: "R3" });
  return (
    <ResultsScreen id="filtrado" documents={FILTERING_DOCUMENTS} bar={(data) => <FilteringBar m={data.mlfilter} choice={choice} onChange={setChoice} />}>
      {(data) => <FilteringPage data={data} choice={choice} />}
    </ResultsScreen>
  );
}

/** For the tests: the page around loaded results, without the loader. */
export function FilteringStatic({ data, choice = { fee: "vip9", env: "R3" } }: { data: ResultsData; choice?: FilteringChoice }): ReactElement {
  return (
    <ResultsPage id="filtrado" documents={FILTERING_DOCUMENTS}>
      <FilteringPage data={data} choice={choice} />
    </ResultsPage>
  );
}

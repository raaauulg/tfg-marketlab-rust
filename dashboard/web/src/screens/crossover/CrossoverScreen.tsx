// The Cruce R1/R2/R3 screen: do a naive backtest (R1), a backtest with costs (R2) and the agent simulation
// (R3) rank the same strategies in the same order? A bar chooses the fee table and the set of strategies; the
// verdicts of the pre-registered hypotheses, the turnover and the latency annex are published for VIP9 only and say so.

import { useMemo, useState, type ReactElement } from "react";
import type { FeeId, XoverBlock } from "../../data/results";
import { useI18n, type Translate } from "../../i18n";
import { Segmented } from "../../ui";
import { BarGroup, BlockGrid, ChoiceBar, PageHeader, ResultsPage, ResultsScreen } from "../validation/kit/Page";
import { useText, type ResultsData } from "../validation/kit/data";
import { period } from "../validation/kit/format";
import { VerdictMark } from "../validation/kit/icons";
import { ConcordanceBlock } from "./blocks/Concordance";
import { ConclusionsBlock } from "./blocks/Conclusions";
import { DecompositionBlock } from "./blocks/Decomposition";
import { ExecutionBlock } from "./blocks/Execution";
import { HypothesesBlock } from "./blocks/Hypotheses";
import { LatencyBlock } from "./blocks/Latency";
import { PnlBlock } from "./blocks/Pnl";
import { RankingsBlock } from "./blocks/Rankings";
import { TurnoverBlock } from "./blocks/Turnover";
import { hypothesis, withPreciseBases, type StrategySet } from "./model";
import "./crossover.css";

export const CROSSOVER_DOCUMENTS = ["docs/fase2/PREREG.md", "docs/fase2/RESULTS.md", "docs/fase2/datos/analysis.json", "docs/fase2/datos/extra.json", "docs/fase2/results/*.csv"];

export interface CrossoverChoice {
  fee: FeeId;
  set: StrategySet;
}

function feeLabel(t: Translate, fee: FeeId): string {
  return t(`res.x.fee.${fee}` as "res.x.fee.vip9");
}

export function CrossoverBar({ x, choice, onChange }: { x: XoverBlock; choice: CrossoverChoice; onChange(next: CrossoverChoice): void }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const table = x.definitions.feeTables.find((f) => f.id === choice.fee);
  const rt = table?.spotRoundTripBp;
  const bp = (v: number) => fmt.fixed(v, Number.isInteger(v) ? 0 : 1);
  return (
    <ChoiceBar testId="xover-bar">
      <BarGroup label={t("res.x.bar.fee")}>
        <Segmented<FeeId>
          label={t("res.x.bar.fee")}
          value={choice.fee}
          options={x.meta.fees.map((fee) => ({ value: fee, label: feeLabel(t, fee) }))}
          onChange={(fee) => onChange({ ...choice, fee })}
          size="bar"
          testId="xover-fee"
        />
        {rt && (
          <span className="ml-res-bar__note" title={t("res.x.bar.roundTripTip")} data-testid="xover-round-trip">
            {t("res.x.bar.roundTrip")} <strong>{`${bp(rt.takerTaker)} · ${bp(rt.makerTaker)} · ${bp(rt.makerMaker)}`}</strong> {text("common.unit.bp")}
          </span>
        )}
      </BarGroup>
      <span className="ml-res-bar__sep" />
      <BarGroup label={t("res.x.bar.set")}>
        <Segmented<StrategySet>
          label={t("res.x.bar.set")}
          value={choice.set}
          options={[
            { value: "headline", label: t("res.x.bar.headline", { n: x.meta.headline.length }) },
            { value: "full", label: fmt.integer(x.meta.full.length) },
          ]}
          onChange={(set) => onChange({ ...choice, set })}
          size="bar"
          testId="xover-set"
        />
      </BarGroup>
      <span className="ml-res-bar__spacer" />
      <BarGroup label={t("res.x.bar.verdicts")}>
        {(["H1", "H2", "H3", "H4"] as const).map((id) => {
          const h = hypothesis(x, id);
          const yes = h.verdict === "confirmed";
          return (
            <span key={id} className="ml-res-chip" title={t("res.x.bar.verdictTip", { fee: feeLabel(t, x.verdicts.fee) })} data-testid={`xover-chip-${id}`}>
              <span className="ml-res-chip__id">{id}</span>
              <VerdictMark verdict={yes ? "holds" : "fails"} size={12} />
              <span className="ml-res-chip__text">{yes ? t("res.x.yes") : t("res.x.no")}</span>
            </span>
          );
        })}
      </BarGroup>
    </ChoiceBar>
  );
}

export function CrossoverPage({ data, choice }: { data: ResultsData; choice: CrossoverChoice }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const x = useMemo(() => withPreciseBases(data.xover, data.mlfilter), [data.xover, data.mlfilter]);
  const m = x.meta;
  return (
    <>
      <PageHeader
        title={t("res.x.title")}
        subtitle={t("res.x.subtitle", {
          windows: fmt.integer(m.windows),
          period: period(lang, m.period.from, m.period.to),
          days: fmt.integer(x.verdicts.days),
          n: fmt.integer(m.headline.length),
        })}
      >
        <div className="ml-x-unit">
          <span className="ml-res-muted">{t("res.x.unitLabel")}</span>
          <span>{data.texts[`common.unit.${m.metricUnit}`]}</span>
        </div>
      </PageHeader>
      <BlockGrid>
        <RankingsBlock x={x} choice={choice} />
        <div className="ml-x-stack">
          <HypothesesBlock x={x} fee={choice.fee} />
          <ConcordanceBlock x={x} fee={choice.fee} />
        </div>
        <PnlBlock x={x} choice={choice} />
        <DecompositionBlock x={x} choice={choice} />
        <TurnoverBlock x={x} fee={choice.fee} />
        <ExecutionBlock x={x} fee={choice.fee} />
        <LatencyBlock x={x} fee={choice.fee} />
        <ConclusionsBlock x={x} />
      </BlockGrid>
    </>
  );
}

export function CrossoverScreen(): ReactElement {
  const [choice, setChoice] = useState<CrossoverChoice>({ fee: "vip9", set: "headline" });
  return (
    <ResultsScreen id="cruce" documents={CROSSOVER_DOCUMENTS} bar={(data) => <CrossoverBar x={data.xover} choice={choice} onChange={setChoice} />}>
      {(data) => <CrossoverPage data={data} choice={choice} />}
    </ResultsScreen>
  );
}

/** For the tests: the whole screen around loaded results, without the loader. */
export function CrossoverStatic({ data, choice = { fee: "vip9", set: "headline" } }: { data: ResultsData; choice?: CrossoverChoice }): ReactElement {
  return (
    <ResultsPage id="cruce" documents={CROSSOVER_DOCUMENTS} bar={<CrossoverBar x={data.xover} choice={choice} onChange={() => undefined} />}>
      <CrossoverPage data={data} choice={choice} />
    </ResultsPage>
  );
}

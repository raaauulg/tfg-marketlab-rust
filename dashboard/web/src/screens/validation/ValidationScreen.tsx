// The Validación screen: the state of the model, the stylised-fact criteria (18 of 21) with the cards of
// those that fail, real against model, the perp-to-spot pass-through, the out-of-sample claims A1–A8, the
// standardised error of the 17 moments, the long runs, the segments and what the model is for. Only what the
// repository publishes: the table of the 21 criteria with their bands is not published, and is not shown.

import type { ReactElement } from "react";
import type { ValidationBlock } from "../../data/results";
import { useI18n } from "../../i18n";
import { BlockGrid, PageHeader, ResultsPage, ResultsScreen } from "./kit/Page";
import { sourceLabel, useResults, useText, type ResultsData } from "./kit/data";
import { Prose } from "./kit/Block";
import { VerdictMark, type Verdict } from "./kit/icons";
import { ClaimsBlock } from "./blocks/Claims";
import { CriteriaBlock } from "./blocks/Criteria";
import { HorizonBlock, SegmentDetailBlock, SegmentsBlock } from "./blocks/Horizon";
import { MomentsBlock } from "./blocks/Moments";
import { PassThroughBlock } from "./blocks/PassThrough";
import { RealVsModelBlock } from "./blocks/RealVsModel";
import { UseBlocks } from "./blocks/Use";
import "./validation.css";

export const VALIDATION_DOCUMENTS = ["docs/MODEL-CARD.md", "docs/VALIDATION-v1.0-6H.md", "docs/CALIBRATION.md", "docs/COMPARISON-v1.0-v1.1.md", "docs/CRITERIA-REVIEW.md", "scripts/figures/data/*.csv"];

/** The claims of the domain rule that out of sample do not hold (A1 and A4). */
export function failingDomainClaims(v: ValidationBlock): string[] {
  return v.claims.rows.filter((row) => row.inDomainRule && row.id !== "domain" && row.judgement.startsWith("not_confirmed")).map((row) => row.id);
}

function StatusCard({ verdict, title, detail, emphasis, tip, testId }: { verdict: Verdict; title: string; detail: string; emphasis?: boolean; tip?: string; testId: string }): ReactElement {
  return (
    <div className={`ml-val-status${emphasis ? " ml-val-status--emphasis" : ""}`} title={tip} data-testid={testId}>
      <VerdictMark verdict={verdict} size={20} />
      <div className="ml-val-status__text">
        <span className="ml-val-status__title">{title}</span>
        <span className="ml-val-status__detail">{detail}</span>
      </div>
    </div>
  );
}

/** The header: the three states of the model and the model in one sentence. */
function ValidationHeader({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const data = useResults();
  const where = (refs: ValidationBlock["criteria"]["source"]) => refs.map((ref) => sourceLabel(data, ref)).join("\n");
  const failing = failingDomainClaims(v);
  const and = (ids: string[]) => (ids.length < 2 ? ids.join("") : `${ids.slice(0, -1).join(", ")} ${t("res.and")} ${ids[ids.length - 1]}`);
  return (
    <PageHeader
      title={t("res.val.title")}
      subtitle={t("res.val.subtitle", { release: v.status.release, model: v.status.model })}
      below={
        <div className="ml-val-sentence">
          <span className="ml-val-sentence__key">{t("res.val.inOneSentence")}</span>
          <Prose textKey={v.status.oneSentenceKey} className="ml-val-sentence__text" />
        </div>
      }
    >
      <StatusCard
        verdict="holds"
        title={t("res.val.state.design")}
        detail={t("res.val.state.designDetail", { within: fmt.integer(v.criteria.withinBand), total: fmt.integer(v.criteria.total), windows: fmt.integer(v.criteria.designWindows) })}
        tip={where(v.criteria.source)}
        testId="val-state-design"
      />
      <StatusCard
        verdict={v.status.outOfSample.domainConfirmed ? "holds" : "fails"}
        title={v.status.outOfSample.domainConfirmed ? t("res.val.state.oosConfirmed") : t("res.val.state.oos")}
        detail={t("res.val.state.oosDetail", { claims: and(failing), windows: fmt.integer(v.status.outOfSample.windows) })}
        emphasis
        tip={`${text(v.status.detailKey)}\n${where([...v.status.source, ...v.claims.source])}`}
        testId="val-state-oos"
      />
      <StatusCard verdict="pending" title={t("res.val.state.holdout")} detail={t("res.val.state.holdoutDetail")} tip={where(v.criteriaV2.source.slice(-1))} testId="val-state-holdout" />
    </PageHeader>
  );
}

/** The page with the results already loaded (the tests render it directly). */
export function ValidationPage({ data }: { data: ResultsData }): ReactElement {
  const v = data.validation;
  return (
    <>
      <ValidationHeader v={v} />
      <BlockGrid>
        <CriteriaBlock v={v} />
        <PassThroughBlock v={v} />
        <RealVsModelBlock v={v} />
        <ClaimsBlock v={v} />
        <MomentsBlock v={v} />
        <div className="ml-val-stack">
          <HorizonBlock v={v} />
          <SegmentsBlock v={v} />
        </div>
        <SegmentDetailBlock v={v} />
        <UseBlocks v={v} />
      </BlockGrid>
    </>
  );
}

export function ValidationScreen(): ReactElement {
  return (
    <ResultsScreen id="validacion" documents={VALIDATION_DOCUMENTS}>
      {(data) => <ValidationPage data={data} />}
    </ResultsScreen>
  );
}

/** For the tests: the whole screen around loaded results, without the loader. */
export function ValidationStatic({ data }: { data: ResultsData }): ReactElement {
  return (
    <ResultsPage id="validacion" documents={VALIDATION_DOCUMENTS}>
      <ValidationPage data={data} />
    </ResultsPage>
  );
}

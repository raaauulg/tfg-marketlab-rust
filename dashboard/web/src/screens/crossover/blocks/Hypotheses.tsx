// The pre-registered hypotheses H1–H4: statement, estimate with its 95 % interval and Holm-adjusted p-value, verdict.
// Published for the primary fee table (VIP9) only; with another table chosen the block says so.

import type { ReactElement } from "react";
import type { FeeId, XoverBlock, XoverHypothesis } from "../../../data/results";
import { useI18n, type Formatters, type Translate } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { interval, num, signed, unitSuffix } from "../../validation/kit/format";
import { VerdictMark } from "../../validation/kit/icons";

/** «p (Holm) < 0,0001» or «p (Holm) = 1». */
export function pText(t: Translate, fmt: Formatters, h: Pick<XoverHypothesis, "pHolm" | "pBelow">): string {
  if (h.pBelow !== null) return t("res.x.hyp.pBelow", { p: num(fmt, h.pBelow) });
  return t("res.x.hyp.pEquals", { p: num(fmt, h.pHolm) });
}

/** The estimate line of a hypothesis: «ρ(R2, R3) = 0,941 [0,931; 0,963] · p (Holm) < 0,0001». */
export function estimateLine(t: Translate, fmt: Formatters, text: (key: string) => string, h: XoverHypothesis): string {
  const decimals = h.unit === "dimensionless" ? 3 : 0;
  const value = h.statistic === "rho_diff" ? num(fmt, h.estimate.value, decimals) : h.estimate.value < 0 ? signed(fmt, h.estimate.value, decimals) : num(fmt, h.estimate.value, decimals);
  const ci = h.estimate.ci95 ? ` ${interval(fmt, h.estimate.ci95, decimals)}` : "";
  const unit = h.unit === "dimensionless" ? "" : unitSuffix(text, "bp");
  return `${t(`res.x.stat.${h.statistic}` as "res.x.stat.rho_R2R3")} = ${value}${ci}${unit} · ${pText(t, fmt, h)}`;
}

export function HypothesesBlock({ x, fee }: { x: XoverBlock; fee: FeeId }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const v = x.verdicts;
  const extra = (h: XoverHypothesis): string | null => {
    if (h.id === "H3") return t("res.x.hyp.h3", { strategy: v.h3.strategy, v: signed(fmt, Math.round(v.h3.responseBp), 0), unit: text("common.unit.bp") });
    if (h.id === "H4")
      return t("res.x.hyp.h4", {
        strategy: v.h4.chosenByR1,
        rank: fmt.integer(v.h4.rankInR3),
        regret: fmt.integer(v.h4.regretBp),
        range: fmt.integer(v.h4.rangeR3Bp),
        unit: text("common.unit.bp"),
      });
    return null;
  };
  return (
    <Block
      id="crossover-hypotheses"
      title={t("res.x.hyp.title")}
      subtitle={
        // With another fee table chosen, the tag of the toolbar names the table of the verdicts.
        fee === v.fee
          ? t("res.x.hyp.subtitle", { fee: t(`res.x.fee.${v.fee}` as "res.x.fee.vip9"), alpha: num(fmt, v.alpha) })
          : t("res.x.hyp.subtitleFixed", { alpha: num(fmt, v.alpha) })
      }
      sources={v.source}
      toolbar={fee !== v.fee ? <span className="ml-x-fixed">{t("res.x.fixedFee", { fee: t(`res.x.fee.${v.fee}` as "res.x.fee.vip9") })}</span> : undefined}
    >
      <ul className="ml-x-hyp" data-testid="xover-hypotheses">
        {v.hypotheses.map((h) => {
          const yes = h.verdict === "confirmed";
          const more = extra(h);
          return (
            <li key={h.id} className="ml-x-hyp__row" title={text(h.noteKey)} data-testid={`xover-${h.id}`}>
              <span className="ml-x-hyp__id">{h.id}</span>
              <div className="ml-x-hyp__body">
                <Prose textKey={h.statementKey} className="ml-x-hyp__statement" />
                <p className="ml-x-hyp__estimate">
                  <Fig>{estimateLine(t, fmt, text, h)}</Fig>
                  {more && <Fig className="ml-res-muted">{` · ${more}`}</Fig>}
                </p>
              </div>
              <span className="ml-res-verdict ml-x-hyp__verdict">
                <VerdictMark verdict={yes ? "holds" : "fails"} />
                {text(v.verdictLabelKeys[h.verdict])}
              </span>
            </li>
          );
        })}
      </ul>
    </Block>
  );
}

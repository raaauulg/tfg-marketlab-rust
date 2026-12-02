// Concordance between the rankings of two environments: Spearman's ρ with its day-bootstrap 95 % interval as a
// forest plot, and Kendall's τ_b, for the chosen fee table; pairs from the most to the least concordant. The vertical
// line marks 0.9, the threshold of H3.

import type { ReactElement } from "react";
import type { FeeId, XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { interval, num } from "../../validation/kit/format";
import { concordancePairs } from "../model";

const pairLabel = (pair: string) => pair.replace("~", " ~ ");

export function ConcordanceBlock({ x, fee }: { x: XoverBlock; fee: FeeId }): ReactElement {
  const { t, fmt } = useI18n();
  const rows = concordancePairs(x, fee);
  const threshold = x.concordance.bootstrap.thresholds.h3;
  const lows = rows.map((r) => r.spearman.ci95?.[0] ?? r.spearman.value);
  const lo = Math.min(Math.floor(Math.min(...lows) * 20) / 20, threshold - 0.1);
  const hi = 1;
  const pos = (v: number) => `${(((v - lo) / (hi - lo)) * 100).toFixed(2)}%`;
  const ticks: number[] = [];
  for (let v = Math.ceil(lo * 20) / 20; v <= hi + 1e-9; v += 0.05) ticks.push(Math.round(v * 100) / 100);
  return (
    <Block
      id="crossover-concordance"
      title={t("res.x.conc.title")}
      subtitle={t("res.x.conc.subtitle")}
      sources={x.concordance.source}
    >
      <table className="ml-res-table ml-x-forest" data-testid="xover-concordance">
        <colgroup>
          <col className="ml-x-forest__pair" />
          <col />
          <col className="ml-x-forest__rho" />
          <col className="ml-x-forest__tau" />
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.x.conc.pair")}</th>
            <th>
              <div className="ml-x-forest__axis">
                {ticks.map((tick) => (
                  <span key={tick} style={{ left: pos(tick) }}>
                    {fmt.fixed(tick, 2)}
                  </span>
                ))}
              </div>
            </th>
            <th className="num">{t("res.x.conc.rho")}</th>
            <th className="num">{t("res.x.conc.tau")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const main = r.pair === "R2~R3";
            const ci = r.spearman.ci95;
            return (
              <tr key={r.pair} className={main ? "ml-x-forest__main" : undefined} data-pair={r.pair}>
                <td className={main ? "ml-res-strong" : undefined}>{pairLabel(r.pair)}</td>
                <td>
                  <div className="ml-x-forest__plot">
                    <span className="ml-x-forest__threshold" style={{ left: pos(threshold) }} />
                    {ci && <span className="ml-x-forest__ci" style={{ left: pos(ci[0]), width: `calc(${pos(ci[1])} - ${pos(ci[0])})` }} />}
                    <span className="ml-x-forest__dot" style={{ left: pos(r.spearman.value) }} />
                  </div>
                </td>
                <td className="num">
                  <Fig strong={main}>
                    {num(fmt, r.spearman.value, 3)} {ci && <span className="ml-res-ci">{interval(fmt, ci, 3)}</span>}
                  </Fig>
                </td>
                <td className="num">
                  <Fig>{num(fmt, r.kendallB.value, 3)}</Fig>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="ml-res-note ml-res-note--muted">{t("res.x.conc.threshold", { v: num(fmt, threshold) })}</p>
      <Prose textKey={x.concordance.readingKey} className="ml-res-note" />
      <Prose textKey={x.concordance.impactRobustnessKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

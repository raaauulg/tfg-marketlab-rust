// Decomposition R3 − R1 = costs (R2 − R1) + fidelity (R3sh2 − R2) + response (R3 − R3sh2), exact per strategy and
// window, for the chosen fee table and set. The largest term of each row is in bold.

import type { ReactElement } from "react";
import type { XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { pnlDecimals, signed } from "../../validation/kit/format";
import type { CrossoverChoice } from "../CrossoverScreen";
import { decompositionRows, largestTerm, pnlShade } from "../model";

export function DecompositionBlock({ x, choice }: { x: XoverBlock; choice: CrossoverChoice }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const rows = decompositionRows(x, choice.fee, choice.set);
  const terms = x.decomposition.terms;
  const cell = (v: number, strong: boolean) => (
    <td className="num ml-res-shade" style={{ ["--shade" as string]: pnlShade(v).toFixed(3) }}>
      <Fig strong={strong}>{signed(fmt, v, pnlDecimals(v))}</Fig>
    </td>
  );
  return (
    <Block
      id="crossover-decomposition"
      title={t("res.x.dec.title")}
      subtitle={t("res.x.dec.subtitle", { fee: t(`res.x.fee.${choice.fee}` as "res.x.fee.vip9") })}
      sources={x.decomposition.source}
      span="1 / 8"
    >
      <table className="ml-res-table ml-x-dec" data-testid="xover-decomposition">
        <colgroup>
          <col className="ml-x-dec__id" />
          <col />
          <col />
          <col />
          <col />
        </colgroup>
        <thead>
          <tr className="ml-x-dec__head">
            <th>{t("res.x.strategy")}</th>
            {terms.map((term) => (
              <th key={term.id} className="num" title={text(term.readingKey)}>
                <span className="ml-x-dec__name">{text(term.nameKey)}</span>
                <span className="ml-x-dec__formula">{term.formula}</span>
              </th>
            ))}
            <th className="num">
              <span className="ml-x-dec__name">{t("res.x.dec.total")}</span>
              <span className="ml-x-dec__formula">{t("res.x.dec.totalFormula")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const big = largestTerm(row);
            return (
              <tr key={row.strategy} data-strategy={row.strategy}>
                <td>
                  <span className="ml-res-rowtag">
                    <span className={`ml-x-swatch ml-res-c-${row.family}`} />
                    <span className="ml-res-mono">{row.strategy}</span>
                  </span>
                </td>
                {cell(row.costs, big === "costs")}
                {cell(row.fidelity, big === "fidelity")}
                {cell(row.response, big === "response")}
                {cell(row.total, true)}
              </tr>
            );
          })}
        </tbody>
      </table>
      <Prose textKey={x.decomposition.identityKey} className="ml-res-note" />
    </Block>
  );
}

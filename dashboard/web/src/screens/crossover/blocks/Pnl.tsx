// P&L by strategy and environment for the chosen fee table and set: the mean over the windows with its paired
// day-bootstrap 95 % interval, shaded by |PnL| on a log scale; «does not trade» where the entry has no operations.
// The last column gives its place in R1 and in R3. The table can be exported as CSV.

import type { ReactElement } from "react";
import type { XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { interval, ordinal } from "../../validation/kit/format";
import type { CrossoverChoice } from "../CrossoverScreen";
import { familyOf, inactive, MAIN_ENVS, pnlCsv, pnlOf, pnlShade, pnlTableDecimals, rankingRow, rankOf, strategiesOf, strategyNameKey } from "../model";

function download(name: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function PnlBlock({ x, choice }: { x: XoverBlock; choice: CrossoverChoice }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const text = useText();
  const { fee, set } = choice;
  const ids = strategiesOf(x, set);
  const r1 = rankingRow(x, fee, "R1");
  const r3 = rankingRow(x, fee, "R3");
  const csvName = `pnl-${fee}-${set === "headline" ? x.meta.headline.length : x.meta.full.length}.csv`;
  return (
    <Block
      id="crossover-pnl"
      title={t("res.x.pnl.title")}
      subtitle={t("res.x.pnl.subtitle", { fee: t(`res.x.fee.${fee}` as "res.x.fee.vip9"), windows: fmt.integer(x.meta.windows) })}
      sources={x.pnl.source}
      span="1 / 13"
      toolbar={
        <button type="button" className="ml-res-toggle" onClick={() => download(csvName, pnlCsv(x, fee, set))} data-testid="xover-pnl-csv">
          {t("res.x.pnl.csv")}
        </button>
      }
    >
      <table className="ml-res-table ml-x-pnl" data-testid="xover-pnl">
        <colgroup>
          <col className="ml-x-pnl__id" />
          <col className="ml-x-pnl__name" />
          {MAIN_ENVS.map((env) => (
            <col key={env} />
          ))}
          <col className="ml-x-pnl__rank" />
        </colgroup>
        <thead>
          <tr>
            <th colSpan={2}>{t("res.x.strategy")}</th>
            {MAIN_ENVS.map((env) => (
              <th key={env} className="num" title={text(`common.env.${env}.definition`)}>
                <span className="ml-res-strong">{env}</span> {t(`res.x.envShort.${env}` as "res.x.envShort.R1")}
              </th>
            ))}
            <th className="num">{t("res.x.pnl.rank")}</th>
          </tr>
        </thead>
        <tbody>
          {ids.map((id) => (
            <tr key={id} data-strategy={id}>
              <td>
                <span className="ml-res-rowtag">
                  <span className={`ml-x-swatch ml-res-c-${familyOf(x, id)}`} />
                  <span className="ml-res-mono">{id}</span>
                </span>
              </td>
              <td>{text(strategyNameKey(x, id))}</td>
              {MAIN_ENVS.map((env) => {
                const e = pnlOf(x, fee, env, id);
                if (!e) return <td key={env} />;
                if (inactive(e)) {
                  return (
                    <td key={env} className="num ml-x-pnl__cell ml-x-pnl__cell--none">
                      <span className="ml-res-ci">{t("res.x.pnl.inactive")}</span> <Fig strong>{fmt.fixed(0, 0)}</Fig>
                    </td>
                  );
                }
                const d = pnlTableDecimals(e.value);
                return (
                  <td key={env} className="num ml-x-pnl__cell ml-res-shade" style={{ ["--shade" as string]: pnlShade(e.value).toFixed(3) }}>
                    {e.ci95 && <span className="ml-res-ci">{interval(fmt, e.ci95, d)}</span>} <Fig strong>{fmt.fixed(e.value, d)}</Fig>
                  </td>
                );
              })}
              <td className="num">
                <Fig>{`${ordinal(lang, rankOf(r1, set, id))} · ${ordinal(lang, rankOf(r3, set, id))}`}</Fig>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Prose textKey={x.pnl.readingKey} className="ml-res-note" />
      {fee === "lp_rebate" && <Prose textKey={x.pnl.rebateArtefactKey} className="ml-res-note ml-res-note--muted" />}
      <Prose textKey={x.pnl.ciMethodKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

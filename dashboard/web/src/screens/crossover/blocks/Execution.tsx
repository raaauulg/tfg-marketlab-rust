// Execution E1–E5: implementation shortfall (bp, lower is better) of five execution algorithms with parent orders of
// 10 or 50 BTC in 30 minutes, by environment, for the chosen fee table; the small number is the place among the five.

import { useState, type ReactElement } from "react";
import type { FeeId, XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Segmented } from "../../../ui";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { ordinal } from "../../validation/kit/format";
import { executionCell, EXECUTION_ENVS } from "../model";

/** Shading of an execution cell: grows from 2 to 9.5 bp. */
export const executionShade = (isBp: number): number => Math.max(0, Math.min(1, (isBp - 2) / 7.5));

export function ExecutionBlock({ x, fee }: { x: XoverBlock; fee: FeeId }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const text = useText();
  const ex = x.execution;
  const [size, setSize] = useState<number>(ex.sizesBtc[0] ?? 10);
  const btc = text("common.unit.btc");
  return (
    <Block
      id="crossover-execution"
      title={t("res.x.exec.title")}
      subtitle={t("res.x.exec.subtitle", { unit: text("common.unit.bp") })}
      sources={ex.source}
      span="1 / 7"
      toolbar={
        <Segmented<number>
          label={t("res.x.exec.size")}
          value={size}
          options={ex.sizesBtc.map((s) => ({ value: s, label: `${fmt.integer(s)} ${btc}` }))}
          onChange={setSize}
          size="panel"
          testId="xover-exec-size"
        />
      }
    >
      <table className="ml-res-table ml-x-exec" data-testid="xover-execution">
        <colgroup>
          <col className="ml-x-exec__name" />
          {EXECUTION_ENVS.map((env) => (
            <col key={env} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.x.exec.algorithm", { fee: t(`res.x.fee.${fee}` as "res.x.fee.vip9"), minutes: fmt.integer(ex.horizonMin) })}</th>
            {EXECUTION_ENVS.map((env) => (
              <th key={env} className="num" title={text(`common.env.${env}.name`)}>
                {env}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ex.entries.map((entry) => (
            <tr key={entry}>
              <td>
                <span className="ml-res-strong">{entry}</span> {text(`xover.execution.${entry}.name`)}
              </td>
              {EXECUTION_ENVS.map((env) => {
                const c = executionCell(x, fee, size, env, entry);
                if (!c) return <td key={env} />;
                return (
                  <td key={env} className="num ml-res-shade" style={{ ["--shade" as string]: executionShade(c.isBp).toFixed(3) }}>
                    <span className="ml-x-exec__rank">{ordinal(lang, c.rank)}</span> <Fig strong>{fmt.fixed(c.isBp, 2)}</Fig>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <Prose textKey={ex.readingKey} className="ml-res-note" />
    </Block>
  );
}

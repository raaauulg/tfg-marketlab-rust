// Block 3: net P&L per entry and environment for the chosen fee table, by base signal: the unfiltered signal and the
// main entry of each track (and the dislocation rule on T4), mean per window with its day-bootstrap 95 % interval;
// «accepts nothing» where a filter does not accept a single event.

import type { ReactElement } from "react";
import type { MlfilterBlock } from "../../../data/results";
import { useI18n, type Formatters } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { interval, signed } from "../../validation/kit/format";
import { pnlShade } from "../../crossover/model";
import type { FilteringChoice } from "../FilteringScreen";
import { acceptsNothing, entryOf, kindOf, netDecimals, pnlOf, TABLE_ENVS, tableEntries } from "../model";

/** A net figure with its sign when positive, and a plain zero when it rounds to zero («+5,4», «0,0», «−1303»). */
export function netText(fmt: Formatters, value: number): string {
  const d = netDecimals(value);
  const shown = Math.round(value * 10 ** d) / 10 ** d;
  if (shown === 0) return fmt.fixed(0, d);
  return shown > 0 ? signed(fmt, shown, d) : fmt.fixed(shown, d);
}

export function NetPnlBlock({ m, choice }: { m: MlfilterBlock; choice: FilteringChoice }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const { fee } = choice;
  return (
    <Block
      id="filter-net-pnl"
      step={3}
      title={t("res.f.pnl.title")}
      subtitle={t("res.f.pnl.subtitle", { fee: t(`res.x.fee.${fee}` as "res.x.fee.vip9") })}
      sources={m.pnl.source}
      span="1 / 8"
    >
      <table className="ml-res-table ml-f-pnl" data-testid="filter-net-pnl">
        <colgroup>
          <col className="ml-f-pnl__entry" />
          {TABLE_ENVS.map((env) => (
            <col key={env} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.f.entry")}</th>
            {TABLE_ENVS.map((env) => (
              <th key={env} className="num" title={text(`common.env.${env}.definition`)}>
                <span className="ml-res-strong">{env}</span> {t(`res.x.envShort.${env}` as "res.x.envShort.R1")}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tableEntries(m).flatMap(({ entries }) =>
            entries.map((id) => {
              const kind = kindOf(m, id);
              const entry = entryOf(m, id);
              return (
                <tr key={id} className={kind === "unfiltered" ? "ml-f-pnl__base" : undefined} data-entry={id} title={entry ? text(entry.descriptionKey) : undefined}>
                  <td>
                    <span className="ml-res-rowtag">
                      <span className={`ml-x-swatch ml-f-c-${kind}`} />
                      <span className="ml-res-mono ml-res-strong">{id}</span>
                      <span>{t(`res.f.kind.${kind}` as "res.f.kind.track3")}</span>
                    </span>
                  </td>
                  {TABLE_ENVS.map((env) => {
                    const e = pnlOf(m, id, env, fee);
                    if (!e) return <td key={env} />;
                    if (kind !== "unfiltered" && acceptsNothing(m, id, env)) {
                      return (
                        <td key={env} className="num ml-f-pnl__none">
                          <span className="ml-res-ci">{t("res.f.pnl.nothing")}</span> <Fig strong>{fmt.fixed(0, 0)}</Fig>
                        </td>
                      );
                    }
                    const d = netDecimals(e.value);
                    const shade = kind === "unfiltered" ? pnlShade(e.value) : pnlShade(e.value) * 0.6;
                    return (
                      <td key={env} className="num ml-res-shade" style={{ ["--shade" as string]: shade.toFixed(3) }}>
                        {e.ci95 && <span className="ml-res-ci">{interval(fmt, e.ci95, d)}</span>} <Fig strong>{netText(fmt, e.value)}</Fig>
                      </td>
                    );
                  })}
                </tr>
              );
            }),
          )}
        </tbody>
      </table>
      <Prose textKey={m.pnl.readingKey} className="ml-res-note" />
      <Prose textKey={m.pnl.opportunityCostKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

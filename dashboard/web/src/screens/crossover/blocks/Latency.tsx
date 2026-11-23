// Latency annex (exploratory, it describes only the model): net P&L with VIP9 in R3 of five strategies with decision
// grids of 1, 10 and 50 ms (1 ms of latency each way) against the main run at 100 ms. Published for VIP9 only.

import type { ReactElement } from "react";
import type { FeeId, XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { LimitMark } from "../../validation/kit/icons";
import { pnlShade } from "../model";

export function LatencyBlock({ x, fee }: { x: XoverBlock; fee: FeeId }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const a = x.latencyAnnex;
  const strategies = [...new Set(a.rows.map((r) => r.strategy))];
  const cell = (strategy: string, grid: number) => a.rows.find((r) => r.strategy === strategy && r.gridMs === grid) ?? null;
  const feeName = t("res.x.fee.vip9");
  return (
    <Block
      id="crossover-latency"
      title={t("res.x.lat.title")}
      subtitle={
        <span className="ml-x-badge" title={text(a.scopeKey)}>
          <LimitMark className="ml-res-mark--limit" />
          {t("res.x.lat.badge")}
        </span>
      }
      sources={a.source}
      span="7 / 13"
      toolbar={fee !== "vip9" ? <span className="ml-x-fixed">{t("res.x.fixedFee", { fee: feeName })}</span> : undefined}
    >
      <table className="ml-res-table ml-x-lat" data-testid="xover-latency">
        <colgroup>
          <col className="ml-x-lat__id" />
          {a.gridsMs.map((g) => (
            <col key={g} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.x.lat.head", { env: a.environment, fee: feeName })}</th>
            {a.gridsMs.map((g) => {
              const main = a.rows.some((r) => r.gridMs === g && r.mainRun);
              return (
                <th key={g} className="num">
                  {main ? t("res.x.lat.main", { ms: fmt.integer(g) }) : `${fmt.integer(g)} ${text("common.unit.ms")}`}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {strategies.map((s) => {
            const family = a.rows.find((r) => r.strategy === s)?.family ?? "makers";
            return (
              <tr key={s} data-strategy={s}>
                <td>
                  <span className="ml-res-rowtag">
                    <span className={`ml-x-swatch ml-res-c-${family}`} />
                    <span className="ml-res-mono">{s}</span>
                  </span>
                </td>
                {a.gridsMs.map((g) => {
                  const c = cell(s, g);
                  if (!c) return <td key={g} />;
                  return (
                    <td
                      key={g}
                      className="num ml-res-shade"
                      style={{ ["--shade" as string]: pnlShade(c.netBpVip9).toFixed(3) }}
                      title={t("res.x.lat.fills", { fills: fmt.integer(Math.round(c.fills)), latency: fmt.integer(c.latencyMs) })}
                    >
                      <Fig strong>{fmt.fixed(Math.round(c.netBpVip9), 0)}</Fig>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      <Prose textKey={a.readingKey} className="ml-res-note" />
      <Prose textKey={a.mixedComparisonKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

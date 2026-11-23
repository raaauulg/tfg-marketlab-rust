// Block 6: the case of the dislocation rule (t1_T4_gap): net P&L per window with its 95 % interval on the real tape
// (R1, R2) and in the simulated market (shadows and R3), events accepted per window and gross per trade; it only pays
// inside the simulator, a fidelity artefact that the track pre-registered.

import type { ReactElement } from "react";
import type { MlfilterBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { interval, num, signed } from "../../validation/kit/format";
import { LimitMark } from "../../validation/kit/icons";
import type { FilteringChoice } from "../FilteringScreen";
import { pnlOf } from "../model";

export function DislocationBlock({ m, choice }: { m: MlfilterBlock; choice: FilteringChoice }): ReactElement {
  const { t, fmt } = useI18n();
  const d = m.dislocation;
  const rows = d.byEnv.map((r) => ({ ...r, pnl: pnlOf(m, d.entry, r.env, choice.fee) ?? r.pnlVip9 }));
  const values = rows.flatMap((r) => [r.pnl.value, ...(r.pnl.ci95 ?? [])]);
  const lo = Math.min(-2, Math.floor(Math.min(...values) / 2) * 2);
  const hi = Math.max(2, Math.ceil(Math.max(...values) / 2) * 2);
  const step = hi - lo > 12 ? 4 : 2;
  const pos = (v: number) => `${(((v - lo) / (hi - lo)) * 100).toFixed(2)}%`;
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  const groups = (["real", "simulated"] as const).map((market) => ({ market, rows: rows.filter((r) => r.market === market) }));
  const feeName = t(`res.x.fee.${choice.fee}` as "res.x.fee.vip9");
  return (
    <Block
      id="filter-dislocation"
      step={6}
      title={t("res.f.disl.title")}
      subtitle={t("res.f.disl.subtitle", { entry: d.entry, threshold: num(fmt, d.thresholdBp), hold: num(fmt, d.holdS), fee: feeName })}
      sources={d.source}
      span="7 / 13"
    >
      <table className="ml-res-table ml-f-disl" data-testid="filter-dislocation">
        <colgroup>
          <col className="ml-f-disl__env" />
          <col />
          <col className="ml-f-disl__pnl" />
          <col className="ml-f-disl__n" />
          <col className="ml-f-disl__n" />
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.f.disl.env")}</th>
            <th>
              <span className="ml-f-disl__plot ml-f-disl__plot--head">
                <span className="ml-f-disl__tick" style={{ left: pos(0) }}>
                  {fmt.integer(0)}
                </span>
              </span>
            </th>
            <th className="num">{t("res.f.disl.pnl")}</th>
            <th className="num">{t("res.f.disl.accepted")}</th>
            <th className="num">{t("res.f.disl.gross")}</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => [
            <tr key={g.market} className="is-group">
              <td colSpan={5}>
                <span className="ml-res-strong">{t(`res.f.disl.${g.market}` as "res.f.disl.real")}</span>{" "}
                <span className="ml-res-muted">{t(`res.f.disl.${g.market}Detail` as "res.f.disl.realDetail")}</span>
              </td>
            </tr>,
            ...g.rows.map((r) => {
              const ci = r.pnl.ci95;
              return (
                <tr key={r.env} data-env={r.env}>
                  <td className="ml-res-strong">{r.env}</td>
                  <td>
                    <span className="ml-f-disl__plot">
                      <span className="ml-f-disl__zero" style={{ left: pos(0) }} />
                      {ci && <span className="ml-f-disl__ci" style={{ left: pos(ci[0]), width: `calc(${pos(ci[1])} - ${pos(ci[0])})` }} />}
                      <span className={`ml-f-disl__dot ml-f-disl__dot--${r.market}`} style={{ left: pos(r.pnl.value) }} />
                    </span>
                  </td>
                  <td className="num">
                    <Fig strong>{r.pnl.value > 0 ? signed(fmt, r.pnl.value, 2) : fmt.fixed(r.pnl.value, 2)}</Fig> {ci && <span className="ml-res-ci">{interval(fmt, ci, 2)}</span>}
                  </td>
                  <td className="num">
                    <Fig>{num(fmt, r.acceptedPerWindow, 2)}</Fig>
                  </td>
                  <td className="num">
                    <Fig>{r.grossPerTrade ? num(fmt, r.grossPerTrade.value, 2) : t("res.f.disl.noGross")}</Fig>
                  </td>
                </tr>
              );
            }),
          ])}
          <tr className="ml-f-disl__axis-row">
            <td />
            <td>
              <span className="ml-f-disl__plot ml-f-disl__axis">
                {ticks.map((tick) => (
                  <span key={tick} style={{ left: pos(tick) }}>
                    {tick > 0 ? `+${fmt.integer(tick)}` : fmt.integer(tick)}
                  </span>
                ))}
              </span>
            </td>
            <td colSpan={3} />
          </tr>
        </tbody>
      </table>
      <div className="ml-f-warning" role="note">
        <LimitMark className="ml-res-mark--limit" />
        <Prose textKey={d.warningKey} />
      </div>
      <Prose textKey={d.mechanismKey} className="ml-res-note" />
      <p className="ml-res-note ml-res-note--muted">
        <Fig>
          {t("res.f.disl.ratio", {
            ratio: fmt.integer(d.simulatedOverRealDislocations),
            count: fmt.integer(d.r3WindowsWithoutAcceptance.count),
            total: fmt.integer(d.r3WindowsWithoutAcceptance.total),
          })}
        </Fig>
      </p>
    </Block>
  );
}

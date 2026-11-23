// Block 2: gross edge per trade by predicted quantile (development, purged cross-validation by days): the mean and the
// top 10 %, 1 % and 0.1 % of the out-of-fold prediction, against the VIP9 taker round trip; with Spearman's ρ between
// prediction and gross; as a chart (each point carries its value for assistive technology and in its tooltip) or as a
// table.

import { useState, type ReactElement } from "react";
import type { MlfilterBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose, useFigureSource } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { num, range } from "../../validation/kit/format";

const QUANTILES = ["meanGross", "top10Percent", "top1Percent", "top0_1Percent"] as const;

export function TopQuantileBlock({ m }: { m: MlfilterBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const source = useFigureSource();
  const q = m.topQuantile;
  const cost = q.vip9RoundTripTakerBp;
  const hi = Math.ceil(Math.max(cost, ...q.rows.map((r) => r.top0_1Percent)) + 0.2);
  const pos = (v: number) => `${((v / hi) * 100).toFixed(2)}%`;
  const ticks = Array.from({ length: hi + 1 }, (_, i) => i);
  const bp = text("common.unit.bp");
  const [table, setTable] = useState(false);
  const pointLabel = (base: string, k: (typeof QUANTILES)[number], v: number) =>
    t("res.f.top.point", { base, quantile: t(`res.f.top.${k}` as "res.f.top.meanGross"), v: num(fmt, v, 2), unit: bp });
  return (
    <Block
      id="filter-top-quantile"
      step={2}
      title={t("res.f.top.title")}
      subtitle={t("res.f.top.subtitle")}
      sources={q.source}
      span="7 / 13"
      toolbar={
        <button type="button" className="ml-res-toggle" aria-pressed={table} onClick={() => setTable(!table)} data-testid="filter-top-table">
          {table ? t("res.seeChart") : t("res.seeTable")}
        </button>
      }
    >
      {table ? (
        <>
      <table className="ml-res-table ml-f-top-table" data-testid="filter-top-quantile-table">
        <thead>
          <tr>
            <th>{t("res.f.top.base")}</th>
            {QUANTILES.map((k) => (
              <th key={k} className="num">
                {t(`res.f.top.${k}` as "res.f.top.meanGross")}
              </th>
            ))}
            <th className="num">{t("res.f.top.rho")}</th>
          </tr>
        </thead>
        <tbody>
          {q.rows.map((r) => (
            <tr key={r.base}>
              <td className="ml-res-strong">{r.base}</td>
              {QUANTILES.map((k) => (
                <td key={k} className="num">
                  <Fig>{num(fmt, r[k], 2)}</Fig>
                </td>
              ))}
              <td className="num">
                <Fig>{num(fmt, r.spearmanPredictedVsGross, 2)}</Fig>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="ml-res-note ml-res-note--muted">{t("res.f.top.tableUnit", { cost: num(fmt, cost, 1), unit: bp })}</p>
        </>
      ) : (
        <>
      <div className="ml-res-legend ml-f-top__legend">
        {QUANTILES.map((k) => (
          <span key={k} className="ml-res-legend__item">
            <span className={`ml-f-qdot ml-f-qdot--${k}`} />
            {t(`res.f.top.${k}` as "res.f.top.meanGross")}
          </span>
        ))}
      </div>
      <table className="ml-res-table ml-f-top" data-testid="filter-top-quantile">
        <colgroup>
          <col className="ml-f-top__base" />
          <col />
          <col className="ml-f-top__rho" />
        </colgroup>
        <thead>
          <tr>
            <th />
            <th>
              <span className="ml-f-top__plot ml-f-top__plot--head">
                <span className="ml-f-top__cost-label" style={{ left: pos(cost) }}>
                  {t("res.f.top.cost", { v: num(fmt, cost, 1), unit: bp })}
                </span>
              </span>
            </th>
            <th className="num">{t("res.f.top.rho")}</th>
          </tr>
        </thead>
        <tbody>
          {q.rows.map((r) => {
            const values = QUANTILES.map((k) => r[k]);
            const max = Math.max(...values);
            return (
              <tr key={r.base}>
                <td className="ml-res-strong">{r.base}</td>
                <td title={source}>
                  <span className="ml-f-top__plot">
                    <span className="ml-f-top__cost" style={{ left: pos(cost) }} />
                    <span className="ml-f-top__link" style={{ left: pos(Math.min(...values)), width: `calc(${pos(max)} - ${pos(Math.min(...values))})` }} />
                    {QUANTILES.map((k) => (
                      <span
                        key={k}
                        className={`ml-f-qdot ml-f-qdot--${k}`}
                        style={{ left: pos(r[k]) }}
                        role="img"
                        aria-label={pointLabel(r.base, k, r[k])}
                        title={pointLabel(r.base, k, r[k])}
                      />
                    ))}
                    <span className="ml-f-top__max" style={{ left: pos(max) }}>
                      {t("res.f.top.max", { v: num(fmt, max, 2) })}
                    </span>
                  </span>
                </td>
                <td className="num">
                  <Fig>{num(fmt, r.spearmanPredictedVsGross, 2)}</Fig>
                </td>
              </tr>
            );
          })}
          <tr className="ml-f-top__axis-row">
            <td />
            <td>
              <span className="ml-f-top__plot ml-f-top__axis">
                {ticks.map((tick) => (
                  <span key={tick} style={{ left: pos(tick) }}>
                    {fmt.integer(tick)}
                  </span>
                ))}
              </span>
            </td>
            <td />
          </tr>
        </tbody>
      </table>
        </>
      )}
      <p className="ml-res-note">
        <Fig>{t("res.f.top.probability", { v: range(fmt, q.probabilityAboveCostPercent), cost: num(fmt, cost, 1), unit: bp })}</Fig>
      </p>
      <Prose textKey={q.readingKey} className="ml-res-note" />
      <Prose textKey={q.definitionKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

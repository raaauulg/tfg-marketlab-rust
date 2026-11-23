// Standardised error of the 17 calibration moments over the validation blocks: the mean z of C99H1 (the released
// model) and of θ̂ (the formal calibration, not released), with the band |z| ≤ 2; as a chart or as a table.

import { scaleLinear } from "d3-scale";
import { useState, type ReactElement } from "react";
import type { ValidationBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose, useFigureSource } from "../kit/Block";
import { num, period } from "../kit/format";
import { typeset } from "../kit/typeset";
import { useWidth } from "../kit/useSize";

const ROW = 16;
const TOP = 6;
const AXIS = 24;
const LABEL_W = 200;

function Chart({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const source = useFigureSource();
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const rows = v.moments.rows;
  const values = rows.flatMap((r) => [r.c99h1, r.thetaHat]);
  const lo = Math.floor((Math.min(...values) - 1) / 5) * 5;
  const hi = Math.max(4, Math.ceil(Math.max(...values) + 1));
  const x = scaleLinear().domain([lo, hi]).range([LABEL_W, width - 12]);
  const height = TOP + rows.length * ROW + AXIS;
  const ticks = x.ticks(7).filter((tick) => Number.isInteger(tick));
  const y = (i: number) => TOP + i * ROW + ROW / 2;
  return (
    <div className="ml-res-chart ml-val-moments" ref={ref} title={source}>
      <svg width={width} height={height} role="img" aria-label={t("res.val.mom.chartLabel")}>
        <rect className="ml-val-moments__band" x={x(-2)} width={x(2) - x(-2)} y={TOP - 4} height={rows.length * ROW + 8} />
        {ticks.map((tick) => (
          <g key={tick}>
            <line className={tick === 0 ? "axis-line" : "grid-line"} x1={x(tick)} x2={x(tick)} y1={TOP - 4} y2={TOP + rows.length * ROW + 4} />
            <text x={x(tick)} y={height - 8} textAnchor="middle">
              {fmt.fixed(tick, 0)}
            </text>
          </g>
        ))}
        {rows.map((r, i) => (
          <g key={r.moment}>
            <text className="ml-val-moments__name" x={12} y={y(i)} dy="0.32em">
              {r.moment}
            </text>
            <text className="label-strong" x={LABEL_W - 16} y={y(i)} dy="0.32em" textAnchor="end">
              {num(fmt, r.c99h1, 2)}
            </text>
            <line className="ml-val-moments__link" x1={x(r.c99h1)} x2={x(r.thetaHat)} y1={y(i)} y2={y(i)} />
            <circle className="ml-val-moments__theta" cx={x(r.thetaHat)} cy={y(i)} r={3.5} />
            <circle className="ml-val-moments__c99" cx={x(r.c99h1)} cy={y(i)} r={3.5} />
          </g>
        ))}
      </svg>
    </div>
  );
}

function Table({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  return (
    <table className="ml-res-table">
      <thead>
        <tr>
          <th>{t("res.val.mom.moment")}</th>
          <th className="num">{t("res.val.mom.c99h1")}</th>
          <th className="num">{typeset(t("res.val.mom.thetaHat"))}</th>
        </tr>
      </thead>
      <tbody>
        {v.moments.rows.map((r) => (
          <tr key={r.moment}>
            <td className="ml-res-mono">{r.moment}</td>
            <td className="num">
              <Fig strong>{num(fmt, r.c99h1, 2)}</Fig>
            </td>
            <td className="num">
              <Fig>{num(fmt, r.thetaHat, 2)}</Fig>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function MomentsBlock({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const [table, setTable] = useState(false);
  const m = v.moments;
  return (
    <Block
      id="validation-moments"
      title={t("res.val.mom.title", { n: m.rows.length })}
      subtitle={t("res.val.mom.subtitle", { blocks: fmt.integer(m.blocks), period: period(lang, m.period.from, m.period.to, false) })}
      sources={m.source}
      span="1 / 7"
      toolbar={
        <button type="button" className="ml-res-toggle" aria-pressed={table} onClick={() => setTable(!table)} data-testid="val-mom-table">
          {table ? t("res.seeChart") : t("res.seeTable")}
        </button>
      }
    >
      <div className="ml-res-legend ml-val-moments__legend">
        <span className="ml-res-legend__item">
          <span className="ml-res-dot ml-res-c-1" />
          {t("res.val.mom.c99h1Key", { release: v.status.release })}
        </span>
        <span className="ml-res-legend__item">
          <span className="ml-val-ring" />
          <span>{typeset(t("res.val.mom.thetaKey"))}</span>
        </span>
        <span className="ml-res-legend__item">
          <span className="ml-val-key ml-val-key--zband" />
          {t("res.val.mom.band")}
        </span>
      </div>
      {table ? <Table v={v} /> : <Chart v={v} />}
      <Prose textKey={m.readingKey} className="ml-res-note" />
      <Prose textKey={m.definitionKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

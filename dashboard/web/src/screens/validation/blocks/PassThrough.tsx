// Perp-to-spot pass-through: beta at 1, 10 and 60 s for the model (Rust engine, with its 95 % interval at 1 s) and
// for the real market (pooled over the days of the windows, with the range between days at 1 s), as a chart or as a
// table.

import { scaleLinear, scalePoint } from "d3-scale";
import { line } from "d3-shape";
import { useState, type ReactElement } from "react";
import type { Interval, ValidationBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose, useFigureSource } from "../kit/Block";
import { useText } from "../kit/data";
import { interval, num, range } from "../kit/format";
import { useSize } from "../kit/useSize";

/** The range between days of the real beta at 1 s (real against model, model card §3.4). */
export function realDayRange(v: ValidationBlock): Interval | null {
  const row = v.realVsModel.rows.find((r) => r.id === "beta_1s");
  return row?.real.find((d) => d.id === "range")?.range ?? null;
}

const MIN_HEIGHT = 240;
const M = { top: 14, right: 64, bottom: 26, left: 40 };

function Chart({ v }: { v: ValidationBlock }): ReactElement {
  const { fmt } = useI18n();
  const [ref, size] = useSize<HTMLDivElement>({ width: 560, height: MIN_HEIGHT });
  const width = size.width;
  const HEIGHT = Math.max(MIN_HEIGHT, size.height);
  const source = useFigureSource();
  const rows = v.passThrough.rows;
  const days = realDayRange(v);
  const all = rows.flatMap((r) => [r.model.value, r.real.value, ...(r.model.ci95 ?? []), ...(r.real.ci95 ?? [])]).concat(days ?? []);
  const lo = Math.floor((Math.min(...all) - 0.02) * 10) / 10;
  const y = scaleLinear().domain([lo, 1]).range([HEIGHT - M.bottom, M.top]);
  const x = scalePoint<number>()
    .domain(rows.map((r) => r.horizonS))
    .range([M.left, width - M.right])
    .padding(0.35);
  const path = line<{ x: number; y: number }>()
    .x((d) => d.x)
    .y((d) => d.y);
  const model = rows.map((r) => ({ x: x(r.horizonS) ?? 0, y: y(r.model.value) }));
  const real = rows.map((r) => ({ x: x(r.horizonS) ?? 0, y: y(r.real.value) }));
  const ticks = y.ticks(6);
  return (
    <div className="ml-res-chart ml-val-pt" ref={ref} title={source}>
      <svg width={width} height={HEIGHT} role="img" aria-label={rows.map((r) => `${r.horizonS} s: ${num(fmt, r.model.value)} / ${num(fmt, r.real.value)}`).join("; ")}>
        {ticks.map((tick) => (
          <g key={tick}>
            <line className="grid-line" x1={M.left} x2={width - M.right / 2} y1={y(tick)} y2={y(tick)} />
            <text x={M.left - 8} y={y(tick)} dy="0.32em" textAnchor="end">
              {fmt.fixed(tick, 1)}
            </text>
          </g>
        ))}
        <line className="axis-line" x1={M.left} x2={M.left} y1={M.top - 6} y2={HEIGHT - M.bottom} />
        <line className="axis-line" x1={M.left} x2={width - M.right / 2} y1={HEIGHT - M.bottom} y2={HEIGHT - M.bottom} />
        {rows.map((r) => (
          <text key={r.horizonS} x={x(r.horizonS)} y={HEIGHT - M.bottom + 16} textAnchor="middle">
            {`${r.horizonS} s`}
          </text>
        ))}
        <path d={path(real) ?? ""} className="ml-val-pt__real-line" />
        <path d={path(model) ?? ""} className="ml-val-pt__model-line" />
        {rows.map((r, i) => {
          const cx = x(r.horizonS) ?? 0;
          const realCi = r.real.ci95 ?? (i === 0 ? days : null);
          // The labels go to the right of the points; when the two points are close, the upper one moves up.
          const close = Math.abs(y(r.model.value) - y(r.real.value)) < 14;
          const realAbove = r.real.value >= r.model.value;
          return (
            <g key={r.horizonS}>
              {r.model.ci95 && <line className="ml-val-pt__ci" x1={cx - 4} x2={cx - 4} y1={y(r.model.ci95[0])} y2={y(r.model.ci95[1])} />}
              {realCi && <line className="ml-val-pt__ci" x1={cx + 4} x2={cx + 4} y1={y(realCi[0])} y2={y(realCi[1])} />}
              <circle className="ml-val-pt__real" cx={cx} cy={y(r.real.value)} r={5} />
              <circle className="ml-val-pt__model" cx={cx} cy={y(r.model.value)} r={5} />
              <text className="label-strong" x={cx + 10} y={y(r.real.value) + (close ? (realAbove ? -8 : 8) : 0)} dy="0.32em">
                {num(fmt, r.real.value)}
              </text>
              <text className="label-strong" x={cx + 10} y={y(r.model.value) + (close ? (realAbove ? 8 : -8) : 0)} dy="0.32em">
                {num(fmt, r.model.value)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function Table({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const days = realDayRange(v);
  return (
    <table className="ml-res-table">
      <thead>
        <tr>
          <th>{t("res.val.pt.horizon")}</th>
          <th className="num">{t("res.val.pt.model")}</th>
          <th className="num">{t("res.val.pt.real")}</th>
        </tr>
      </thead>
      <tbody>
        {v.passThrough.rows.map((r, i) => (
          <tr key={r.horizonS}>
            <td>{`${r.horizonS} s`}</td>
            <td className="num">
              <Fig strong>{num(fmt, r.model.value)}</Fig> {r.model.ci95 && <Fig className="ml-res-ci">{interval(fmt, r.model.ci95)}</Fig>}
            </td>
            <td className="num">
              <Fig>{num(fmt, r.real.value)}</Fig>{" "}
              {i === 0 && days && <Fig className="ml-res-ci">{t("res.val.pt.days", { v: range(fmt, days) })}</Fig>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function PassThroughBlock({ v }: { v: ValidationBlock }): ReactElement {
  const { t } = useI18n();
  const text = useText();
  const [table, setTable] = useState(false);
  const beta1 = v.realVsModel.source.slice(0, 1);
  return (
    <Block
      id="validation-pass-through"
      title={t("res.val.pt.title")}
      subtitle={t("res.val.pt.subtitle")}
      sources={[...v.passThrough.source, ...beta1]}
      span="8 / 13"
      toolbar={
        <button type="button" className="ml-res-toggle" aria-pressed={table} onClick={() => setTable(!table)} data-testid="val-pt-table">
          {table ? t("res.seeChart") : t("res.seeTable")}
        </button>
      }
    >
      <div className="ml-res-legend ml-val-pt__legend">
        <span className="ml-res-legend__item">
          <span className="ml-res-dot ml-res-c-1" />
          {text(v.passThrough.modelSeriesKey)}
        </span>
        <span className="ml-res-legend__item">
          <span className="ml-res-dot ml-val-dot--real" />
          {t("res.val.pt.realPooled", { name: text(v.passThrough.realSeriesKey) })}
        </span>
        <span className="ml-res-legend__item">
          <span className="ml-val-key ml-val-key--ci" />
          {t("res.val.pt.ci")}
        </span>
      </div>
      {table ? <Table v={v} /> : <Chart v={v} />}
      <Prose textKey={v.passThrough.readingKey} className="ml-res-note" />
    </Block>
  );
}

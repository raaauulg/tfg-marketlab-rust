// Block 1: gross edge per trade (zero fee) of the filters that trade, against the round-trip cost of the chosen fee
// table (dashed lines: taker–taker, maker–taker, maker–maker), in the chosen environment; with the range of the mean
// gross edge of the signals in development.

import type { ReactElement } from "react";
import type { MlfilterBlock, XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose, useFigureSource } from "../../validation/kit/Block";
import { interval, num, range } from "../../validation/kit/format";
import type { FilteringChoice } from "../FilteringScreen";
import { kindOf, roundTrip } from "../model";

/** The rows of block 1 in an environment: the entries with a gross edge per trade, largest first. */
export function grossRows(m: MlfilterBlock, env: string) {
  return m.grossEdge.rows.filter((r) => r.env === env && r.grossPerTrade !== null).sort((a, b) => (a.track === b.track ? 0 : a.track === "track3" ? -1 : 1) || b.grossPerTrade!.value - a.grossPerTrade!.value);
}

export function GrossEdgeBlock({ m, x, choice }: { m: MlfilterBlock; x: XoverBlock; choice: FilteringChoice }): ReactElement {
  const { t, fmt } = useI18n();
  const source = useFigureSource();
  const rows = grossRows(m, choice.env);
  const rt = roundTrip(x, choice.fee);
  const dev = m.costs.development.grossPerTradeBp;
  const costs = rt ? [rt.makerMaker, rt.makerTaker, rt.takerTaker] : [];
  const values = rows.flatMap((r) => [r.grossPerTrade!.value, ...(r.grossPerTrade!.ci95 ?? [])]).concat(costs, dev);
  const lo = Math.min(-1, Math.floor(Math.min(...values)));
  const hi = Math.max(1, Math.ceil(Math.max(...values)));
  const pos = (v: number) => `${(((v - lo) / (hi - lo)) * 100).toFixed(2)}%`;
  const span = (a: number, b: number) => ({ left: pos(Math.min(a, b)), width: `calc(${pos(Math.max(a, b))} - ${pos(Math.min(a, b))})` });
  const ticks: number[] = [];
  for (let v = lo; v <= hi; v += 1) ticks.push(v);
  const feeName = t(`res.x.fee.${choice.fee}` as "res.x.fee.vip9");
  const uniqueCosts = [...new Set(costs)];
  return (
    <Block
      id="filter-gross-edge"
      step={1}
      title={t("res.f.edge.title")}
      subtitle={t("res.f.edge.subtitle", { env: choice.env })}
      sources={[...m.grossEdge.source, ...m.costs.source]}
      span="1 / 7"
    >
      <div className="ml-f-edge" title={source} data-testid="filter-gross-edge">
        <div className="ml-f-edge__labels">
          <span className="ml-f-edge__head" />
          {rows.map((r) => (
            <span key={r.entry} className="ml-f-edge__label">
              <span className="ml-res-mono ml-res-strong">{r.entry}</span>
              <span className="ml-res-muted">{t("res.f.edge.kind", { kind: t(`res.f.kind.${kindOf(m, r.entry)}` as "res.f.kind.track3"), base: r.base })}</span>
            </span>
          ))}
          <span className="ml-f-edge__label">
            <span className="ml-res-strong">{t("res.f.edge.dev")}</span>
            <span className="ml-res-muted">{t("res.f.edge.devDetail")}</span>
          </span>
        </div>
        <div className="ml-f-edge__plot">
          <span className="ml-f-edge__head ml-f-edge__costs">
            {rt && <span className="ml-f-edge__costs-title">{t("res.f.edge.costs", { fee: feeName })}</span>}
          </span>
          {uniqueCosts.map((c) => (
            <span key={c} className="ml-f-edge__cost" style={{ left: pos(c) }}>
              <span className="ml-f-edge__cost-label">{num(fmt, c, Number.isInteger(c) ? 0 : 1)}</span>
            </span>
          ))}
          <span className="ml-f-edge__zero" style={{ left: pos(0) }} />
          {rows.map((r) => {
            const g = r.grossPerTrade!;
            return (
              <span key={r.entry} className="ml-f-edge__row">
                <span className={`ml-f-edge__bar ml-f-c-${kindOf(m, r.entry)}`} style={span(0, g.value)} />
                {g.ci95 && <span className="ml-f-edge__ci" style={span(g.ci95[0], g.ci95[1])} />}
              </span>
            );
          })}
          <span className="ml-f-edge__row">
            <span className="ml-f-edge__bar ml-f-edge__bar--dev" style={span(dev[0], dev[1])} />
          </span>
          <span className="ml-f-edge__axis">
            {ticks.map((tick) => (
              <span key={tick} style={{ left: pos(tick) }}>
                {fmt.fixed(tick, 0)}
              </span>
            ))}
          </span>
        </div>
        <div className="ml-f-edge__values">
          <span className="ml-f-edge__head ml-res-muted">{t("res.f.edge.grossCi")}</span>
          {rows.map((r) => {
            const g = r.grossPerTrade!;
            return (
              <span key={r.entry} className="ml-f-edge__value">
                <Fig strong>{num(fmt, g.value, 2)}</Fig>
                {g.ci95 && <Fig className="ml-res-ci">{interval(fmt, g.ci95, 2)}</Fig>}
              </span>
            );
          })}
          <span className="ml-f-edge__value">
            <Fig strong>{range(fmt, dev)}</Fig>
            <span className="ml-res-ci">{t("res.f.edge.devRange")}</span>
          </span>
        </div>
      </div>
      <Prose textKey={m.costs.readingKey} className="ml-res-note" />
      <Prose textKey={m.grossEdge.readingKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

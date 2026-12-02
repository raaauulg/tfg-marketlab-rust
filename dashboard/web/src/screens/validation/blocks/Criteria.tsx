// Stylised-fact criteria: the score (18 of 21) as a strip of 21 cells, and a card for each criterion the model card
// names (the three that fail and the one at the limit). A card draws its values against its band only when the card
// publishes that band; otherwise it says that there are no figures to compare with.

import { scaleLinear } from "d3-scale";
import type { ReactElement } from "react";
import type { Datum, ValidationBlock, ValidationCriterionCard } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose, useFigureSource } from "../kit/Block";
import { useText } from "../kit/data";
import { num, range } from "../kit/format";
import { NoneMark, VerdictMark } from "../kit/icons";

type Cell = "within" | "limit" | "out";

/** The 21 cells of the score: within band, at the limit (passing with the most windows allowed out) and out. */
export function criteriaStrip(v: ValidationBlock): { kind: Cell; id: string | null }[] {
  const limit = v.criteria.cards.filter((card) => card.status === "pass_at_limit");
  const out = v.criteria.cards.filter((card) => card.status === "fail");
  const within = v.criteria.withinBand - limit.length;
  return [
    ...Array.from({ length: within }, () => ({ kind: "within" as const, id: null })),
    ...limit.map((card) => ({ kind: "limit" as const, id: card.id })),
    ...out.map((card) => ({ kind: "out" as const, id: card.id })),
  ];
}

function Scale({ card }: { card: ValidationCriterionCard }): ReactElement | null {
  const { t, fmt } = useI18n();
  const text = useText();
  const source = useFigureSource();
  const values: number[] = [];
  const push = (d: Datum | null) => {
    if (!d) return;
    if (d.range) values.push(...d.range);
    if (d.value !== null) values.push(d.value);
  };
  push(card.sim);
  push(card.band);
  push(card.real);
  if (values.length === 0) return null;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = (hi - lo) * 0.12;
  const x = scaleLinear().domain([lo - pad, hi + pad]).nice(5);
  const ticks = x.ticks(5);
  const pos = (value: number) => `${(x(value) * 100).toFixed(2)}%`;
  const span = (r: [number, number]) => ({ left: pos(r[0]), width: `${((x(r[1]) - x(r[0])) * 100).toFixed(2)}%` });
  const unit = card.sim?.unit === "btc" ? ` ${text("common.unit.btc")}` : "";
  const tickDecimals = Math.max(0, ...ticks.map((v) => (Number.isInteger(v) ? 0 : String(v).split(".")[1]?.length ?? 0)));
  const band = card.band;
  return (
    <>
      <div className="ml-val-scale" title={source}>
        <div className="ml-val-scale__axis" />
        {band?.range && <div className="ml-val-scale__band" style={span(band.range)} />}
        {band && band.value !== null && <div className="ml-val-scale__ceiling" style={{ left: pos(band.value) }} />}
        {card.real?.range && <div className="ml-val-scale__real" style={span(card.real.range)} />}
        {card.sim?.range && <div className="ml-val-scale__sim" style={span(card.sim.range)} />}
        {ticks.map((tick, i) => (
          <span key={tick} className="ml-val-scale__tick" style={{ left: pos(tick) }}>
            {fmt.fixed(tick, tickDecimals)}
            {i === ticks.length - 1 ? unit : ""}
          </span>
        ))}
      </div>
      <div className="ml-res-legend">
        {card.sim?.range && (
          <span className="ml-res-legend__item">
            <span className="ml-val-key ml-val-key--sim" />
            <Fig>{t("res.val.crit.sim", { v: range(fmt, card.sim.range) })}</Fig>
          </span>
        )}
        {card.real?.range && (
          <span className="ml-res-legend__item">
            <span className="ml-val-key ml-val-key--real" />
            <Fig>{t("res.val.crit.real", { v: range(fmt, card.real.range) })}</Fig>
          </span>
        )}
        {band && band.value !== null && (
          <span className="ml-res-legend__item">
            <span className="ml-val-key ml-val-key--ceiling" />
            <Fig>{t("res.val.crit.ceiling", { v: num(fmt, band.value) })}</Fig>
          </span>
        )}
        {band?.range && (
          <span className="ml-res-legend__item">
            <span className="ml-val-key ml-val-key--band" />
            <Fig>{t("res.val.crit.band", { v: range(fmt, band.range) })}</Fig>
          </span>
        )}
      </div>
    </>
  );
}

function CriterionCard({ card }: { card: ValidationCriterionCard }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const failing = card.status === "fail";
  const counts = { count: fmt.integer(card.windowsOut.count), total: fmt.integer(card.windowsOut.total) };
  return (
    <article className="ml-val-card" data-testid={`val-criterion-${card.id}`}>
      <div className="ml-val-card__head">
        <span className="ml-res-mono ml-res-ink2">{card.id}</span>
        <span className="ml-val-card__name">{text(card.nameKey)}</span>
        <span className="ml-val-card__verdict">
          <VerdictMark verdict={failing ? "fails" : "limit"} />
          <Fig strong>{failing ? t("res.val.crit.fails", counts) : t("res.val.crit.atLimit", counts)}</Fig>
        </span>
      </div>
      {card.bandPublished ? (
        <Scale card={card} />
      ) : (
        <div className="ml-val-noband">
          <NoneMark className="ml-res-mark--none" />
          <span>{t("res.val.crit.noBand")}</span>
        </div>
      )}
      <Prose textKey={card.noteKey} />
    </article>
  );
}

export function CriteriaBlock({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const strip = criteriaStrip(v);
  const count = (kind: Cell) => strip.filter((cell) => cell.kind === kind).length;
  const c = v.criteria;
  const cellLabel = (cell: { kind: Cell; id: string | null }) =>
    cell.kind === "within" ? t("res.val.crit.within") : `${cell.id} · ${cell.kind === "limit" ? t("res.val.crit.limit") : t("res.val.crit.out")}`;
  return (
    <Block
      id="validation-criteria"
      title={t("res.val.crit.title")}
      subtitle={t("res.val.crit.subtitle", { windows: fmt.integer(c.designWindows) })}
      sources={c.source}
      span="1 / 8"
    >
      <div className="ml-val-score">
        <div className="ml-val-score__figure" data-testid="val-score">
          <Fig className="ml-val-score__big">
            {fmt.integer(c.withinBand)}
            <span className="ml-val-score__total"> / {fmt.integer(c.total)}</span>
          </Fig>
          <span className="ml-res-ink2">{t("res.val.crit.withinBand")}</span>
        </div>
        <div className="ml-val-score__right">
          <div className="ml-val-strip" role="img" aria-label={t("res.val.crit.stripLabel", { within: c.withinBand, total: c.total })}>
            {strip.map((cell, i) => (
              <span key={i} className={`ml-val-strip__cell ml-val-strip__cell--${cell.kind}`} title={cellLabel(cell)}>
                {cell.kind === "limit" ? "!" : cell.kind === "out" ? "×" : ""}
              </span>
            ))}
          </div>
          <div className="ml-val-strip__legend">
            <span className="ml-res-legend__item">
              <span className="ml-val-key ml-val-key--within" />
              {t("res.val.crit.legendWithin", { n: count("within") })}
            </span>
            <span className="ml-res-legend__item">
              <span className="ml-val-key ml-val-key--limit" />
              {t("res.val.crit.legendLimit", { n: count("limit") })}
            </span>
            <span className="ml-res-legend__item">
              <span className="ml-val-key ml-val-key--out" />
              {t("res.val.crit.legendOut", { n: count("out") })}
            </span>
            <span className="ml-res-block__spacer" />
            <span className="ml-res-muted">{t("res.val.crit.rule", { allowed: c.allowedWindowsOut, windows: c.designWindows })}</span>
          </div>
        </div>
      </div>
      <div className="ml-val-cards">
        {c.cards.map((card) => (
          <CriterionCard key={card.id} card={card} />
        ))}
      </div>
      <p className="ml-res-note ml-res-note--muted">{t(c.bandsPublished ? "res.val.crit.footBands" : "res.val.crit.footNoBands")}</p>
    </Block>
  );
}

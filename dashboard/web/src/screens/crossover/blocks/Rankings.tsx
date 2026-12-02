// Rankings R1 → R2 → R3sh2 → R3 as a slope chart: one line per strategy, coloured by family, from its place in the
// naive backtest (left, with names in R1 order) to its place in the agent simulation (right, in R3 order). Hovering
// or focusing a strategy highlights its path and says its places; by default the path of the strategy R1 would pick.

import { useState, type ReactElement } from "react";
import type { EnvId, XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Prose, useFigureSource } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { num, ordinal } from "../../validation/kit/format";
import { useWidth } from "../../validation/kit/useSize";
import type { CrossoverChoice } from "../CrossoverScreen";
import { familyOf, MAIN_ENVS, orderOf, rankingRow, rankOf, strategiesOf, strategyNameKey } from "../model";

const ROW = 22;
const HEAD = 26;
const SIDE = 268;

/** «1.ª en R1 y R2 · 3.ª en R3sh2 y R3»: the places of a strategy, environments with the same place together. */
export function placesText(lang: "es" | "en", and: string, word: (place: string, envs: string) => string, places: { env: EnvId; rank: number }[]): string {
  const groups: { rank: number; envs: EnvId[] }[] = [];
  for (const p of places) {
    const last = groups[groups.length - 1];
    if (last && last.rank === p.rank) last.envs.push(p.env);
    else groups.push({ rank: p.rank, envs: [p.env] });
  }
  const list = (envs: EnvId[]) => (envs.length < 2 ? envs.join("") : `${envs.slice(0, -1).join(", ")} ${and} ${envs[envs.length - 1]}`);
  return groups.map((g) => word(ordinal(lang, g.rank, true), list(g.envs))).join(" · ");
}

export function RankingsBlock({ x, choice }: { x: XoverBlock; choice: CrossoverChoice }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const text = useText();
  const source = useFigureSource();
  const [ref, width] = useWidth<HTMLDivElement>(800);
  const [hover, setHover] = useState<string | null>(null);
  const { fee, set } = choice;
  const rows = MAIN_ENVS.map((env) => rankingRow(x, fee, env));
  const ids = strategiesOf(x, set);
  const first = orderOf(rows[0]!, set);
  const last = orderOf(rows[rows.length - 1]!, set);
  const n = ids.length;
  const height = HEAD + n * ROW + 4;
  const left = SIDE;
  const right = Math.max(left + 200, width - SIDE);
  const xOf = (i: number) => left + 16 + ((right - left - 32) * i) / (MAIN_ENVS.length - 1);
  const yOf = (rank: number) => HEAD + (rank - 1) * ROW + ROW / 2;
  const highlighted = hover ?? first[0] ?? null;
  const places = (id: string) => MAIN_ENVS.map((env, i) => ({ env, rank: rankOf(rows[i]!, set, id) }));
  const chosen = x.verdicts.h4.chosenByR1;
  const tipId = hover;
  const tipRank = tipId ? rankOf(rows[1]!, set, tipId) : 0;
  const families = [...new Set(ids.map((id) => familyOf(x, id)))];
  return (
    <Block
      id="crossover-rankings"
      title={t("res.x.rank.title")}
      subtitle={t("res.x.rank.subtitle", { fee: t(`res.x.fee.${fee}` as "res.x.fee.vip9"), windows: fmt.integer(x.meta.windows) })}
      sources={x.rankings.source}
      span="1 / 8"
      toolbar={
        <span className="ml-res-legend">
          {families.map((family) => (
            <span key={family} className="ml-res-legend__item">
              <span className={`ml-x-swatch ml-res-c-${family}`} />
              {text(`common.family.${family}`)}
            </span>
          ))}
        </span>
      }
    >
      <div className="ml-res-chart ml-x-slope" ref={ref} title={source} onMouseLeave={() => setHover(null)} data-testid="xover-slope">
        <svg width={width} height={height} role="img" aria-label={t("res.x.rank.chartLabel")}>
          <text className="label-strong" x={12} y={14}>
            {t(`res.x.env.R1` as "res.x.env.R1")}
          </text>
          {MAIN_ENVS.map((env, i) =>
            i === 0 || i === MAIN_ENVS.length - 1 ? null : (
              <text key={env} className="label-strong" x={xOf(i)} y={14} textAnchor="middle">
                {t(`res.x.env.${env}` as "res.x.env.R1")}
              </text>
            ),
          )}
          <text className="label-strong" x={width - 12} y={14} textAnchor="end">
            {t(`res.x.env.R3` as "res.x.env.R1")}
          </text>
          {MAIN_ENVS.map((env, i) => (
            <line key={env} className="grid-line" x1={xOf(i)} x2={xOf(i)} y1={HEAD} y2={height - 4} />
          ))}
          {ids.map((id) => {
            const p = places(id);
            const on = id === highlighted;
            const d = p.map((q, i) => `${i === 0 ? "M" : "L"}${xOf(i)},${yOf(q.rank)}`).join("");
            return (
              <g
                key={id}
                className={`ml-x-slope__line ml-res-c-${familyOf(x, id)}${on ? " is-on" : ""}${hover && !on ? " is-off" : ""}`}
                onMouseEnter={() => setHover(id)}
                data-strategy={id}
              >
                <path d={d} className="ml-x-slope__hit" />
                <path d={d} />
                {p.map((q, i) => (
                  <circle key={q.env} cx={xOf(i)} cy={yOf(q.rank)} r={on ? 4.5 : 3} />
                ))}
              </g>
            );
          })}
          {first.map((id, i) => (
            <g
              key={`l-${id}`}
              className={`ml-x-slope__label${id === highlighted ? " is-on" : ""}`}
              onMouseEnter={() => setHover(id)}
              onFocus={() => setHover(id)}
              onBlur={() => setHover(null)}
              tabIndex={0}
              data-label={id}
              aria-label={`${id} · ${placesText(lang, t("res.and"), (place, envs) => t("res.x.rank.place", { place, envs }), places(id))}`}
            >
              <rect x={0} y={yOf(i + 1) - ROW / 2} width={SIDE - 8} height={ROW} className="ml-x-slope__row" />
              <text className="label-muted" x={26} y={yOf(i + 1)} dy="0.32em" textAnchor="end">
                {fmt.integer(i + 1)}
              </text>
              <rect x={32} y={yOf(i + 1) - 1} width={10} height={2} className={`ml-x-slope__swatch ml-res-c-${familyOf(x, id)}`} />
              <text className="ml-x-slope__id" x={48} y={yOf(i + 1)} dy="0.32em">
                {id}
              </text>
              <text x={98} y={yOf(i + 1)} dy="0.32em">
                {text(strategyNameKey(x, id))}
              </text>
            </g>
          ))}
          {last.map((id, i) => (
            <g key={`r-${id}`} className={`ml-x-slope__label${id === highlighted ? " is-on" : ""}`} onMouseEnter={() => setHover(id)}>
              <rect x={width - SIDE + 8} y={yOf(i + 1) - ROW / 2} width={SIDE - 8} height={ROW} className="ml-x-slope__row" />
              <text x={width - 92} y={yOf(i + 1)} dy="0.32em" textAnchor="end">
                {text(strategyNameKey(x, id))}
              </text>
              <text className="ml-x-slope__id" x={width - 40} y={yOf(i + 1)} dy="0.32em" textAnchor="end">
                {id}
              </text>
              <rect x={width - 34} y={yOf(i + 1) - 1} width={10} height={2} className={`ml-x-slope__swatch ml-res-c-${familyOf(x, id)}`} />
              <text className="label-muted" x={width - 12} y={yOf(i + 1)} dy="0.32em" textAnchor="end">
                {fmt.integer(i + 1)}
              </text>
            </g>
          ))}
        </svg>
        {tipId && (
          <div className="ml-x-tip" style={{ left: xOf(1) - 20, top: yOf(tipRank) + 14 }} role="status" data-testid="xover-slope-tip">
            <p className="ml-x-tip__title">
              <span className={`ml-x-swatch ml-res-c-${familyOf(x, tipId)}`} />
              <strong>{tipId}</strong> · {text(strategyNameKey(x, tipId))}
            </p>
            <p>{placesText(lang, t("res.and"), (place, envs) => t("res.x.rank.place", { place, envs }), places(tipId))}</p>
            <p className="ml-res-muted">
              {t("res.x.rank.meanR3", { v: num(fmt, Math.round(rows[rows.length - 1]!.meanBp[tipId] ?? 0), 0), unit: text("common.unit.bp") })}
            </p>
            {fee === x.verdicts.fee && tipId === chosen && (
              <p className="ml-res-muted">{t("res.x.rank.chosen", { regret: fmt.integer(x.verdicts.h4.regretBp), unit: text("common.unit.bp") })}</p>
            )}
          </div>
        )}
      </div>
      <p className="ml-res-note ml-res-note--muted">{MAIN_ENVS.map((env) => text(`common.env.${env}.name`)).join(" · ")}</p>
      {fee !== x.verdicts.fee && (
        // The readings below are those of the main fee table, whatever table the chart shows.
        <p className="ml-res-note" data-testid="xover-rank-fixed">
          <span className="ml-x-fixed">{t("res.x.fixedFee", { fee: t(`res.x.fee.${x.verdicts.fee}` as "res.x.fee.vip9") })}</span>
        </p>
      )}
      <Prose textKey={x.rankings.readingKey} className="ml-res-note" />
      <Prose textKey={x.rankings.turnoverReadingKey} className="ml-res-note" />
      <Prose textKey={x.rankings.t2ReadingKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

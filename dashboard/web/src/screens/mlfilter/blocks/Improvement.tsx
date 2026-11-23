// Block 4: improvement over not filtering, the paired difference per window of each filter against its unfiltered
// signal, for the chosen fee table and environment.

import type { ReactElement } from "react";
import type { MlfilterBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { num, signed } from "../../validation/kit/format";
import type { FilteringChoice } from "../FilteringScreen";
import { kindOf, netDecimals, pnlOf, tableEntries } from "../model";

export function ImprovementBlock({ m, choice }: { m: MlfilterBlock; choice: FilteringChoice }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const { fee, env } = choice;
  const groups = tableEntries(m).map(({ base, entries }) => ({
    base,
    unfiltered: pnlOf(m, base, env, fee),
    rows: entries
      .filter((id) => id !== base)
      .map((id) => ({ id, row: m.delta.rows.find((r) => r.entry === id && r.versus === "unfiltered" && r.env === env && r.fee === fee) ?? null }))
      .filter((r) => r.row !== null),
  }));
  const max = Math.max(1, ...groups.flatMap((g) => g.rows.map((r) => Math.abs(r.row!.difference.value))));
  const all = groups.flatMap((g) => g.rows.map((r) => r.row!));
  const pFloor = 1 / m.meta.bootstrap.replicas;
  const allBelow = all.length > 0 && all.every((r) => r.difference.value > 0 && r.pAtMostZero < pFloor);
  const bp = text("common.unit.bp");
  return (
    <Block
      id="filter-improvement"
      step={4}
      title={t("res.f.delta.title")}
      subtitle={t("res.f.delta.subtitle", { fee: t(`res.x.fee.${fee}` as "res.x.fee.vip9"), env })}
      sources={m.delta.source}
      span="8 / 13"
    >
      <table className="ml-res-table ml-f-delta" data-testid="filter-improvement">
        <colgroup>
          <col className="ml-f-delta__entry" />
          <col />
          <col className="ml-f-delta__value" />
        </colgroup>
        <tbody>
          {groups.map((g) => [
            <tr key={g.base} className="is-group">
              <td colSpan={3}>
                <span className="ml-res-strong">{g.base}</span>{" "}
                {g.unfiltered && (
                  <Fig className="ml-res-muted">{t("res.f.delta.base", { v: signed(fmt, Math.round(g.unfiltered.value), 0), unit: bp })}</Fig>
                )}
              </td>
            </tr>,
            ...g.rows.map(({ id, row }) => {
              const v = row!.difference.value;
              const kind = kindOf(m, id);
              return (
                <tr key={id} data-entry={id} title={row!.difference.ci95 ? `${t("res.f.delta.ci")} [${num(fmt, row!.difference.ci95[0], netDecimals(v))}; ${num(fmt, row!.difference.ci95[1], netDecimals(v))}]` : undefined}>
                  <td>
                    <span className="ml-res-rowtag">
                      <span className={`ml-x-swatch ml-f-c-${kind}`} />
                      {t(`res.f.kind.${kind}` as "res.f.kind.track3")}
                    </span>
                  </td>
                  <td>
                    <span className="ml-res-bar-track ml-f-delta__track">
                      <span className={`ml-res-bar-fill${v < 0 ? " ml-f-delta__fill--neg" : ""}`} style={{ width: `${((Math.abs(v) / max) * 100).toFixed(1)}%` }} />
                    </span>
                  </td>
                  <td className="num">
                    <Fig strong>{signed(fmt, Math.abs(v) < 10 ? v : Math.round(v), netDecimals(v))}</Fig>
                  </td>
                </tr>
              );
            }),
          ])}
        </tbody>
      </table>
      {allBelow && <p className="ml-res-note">{t("res.f.delta.allP", { p: num(fmt, pFloor) })}</p>}
      <Prose textKey={m.delta.readingKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

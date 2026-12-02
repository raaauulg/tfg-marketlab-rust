// Summary by track (VIP9, R3): the best entry of each approach, its net P&L per window with its 95 % interval and the
// reading of the track report; then the conclusions of the study.

import type { ReactElement } from "react";
import type { MlfilterBlock } from "../../../data/results";
import { useI18n, type Formatters } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { interval, signed } from "../../validation/kit/format";
import { GAP_ENTRY } from "../model";

/** A summary figure as the track reports write it: «0», «−0,06», «+6,04», «−681,2». */
export function summaryText(fmt: Formatters, value: number): string {
  if (value === 0) return fmt.fixed(0, 0);
  const d = Math.abs(value) < 10 ? 2 : 1;
  return value > 0 ? signed(fmt, value, d) : fmt.fixed(value, d);
}

export function SummaryBlock({ m }: { m: MlfilterBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const s = m.summary;
  const trackName = (id: string) => m.meta.tracks.find((tr) => tr.id === id)?.nameKey;
  return (
    <Block
      id="filter-summary"
      title={t("res.f.sum.title")}
      subtitle={t("res.f.sum.subtitle", { fee: t(`res.x.fee.${s.fee}` as "res.x.fee.vip9"), env: s.env })}
      sources={s.source}
      span="1 / 13"
    >
      <table className="ml-res-table ml-f-sum" data-testid="filter-summary">
        <colgroup>
          <col className="ml-f-sum__track" />
          <col className="ml-f-sum__best" />
          <col className="ml-f-sum__pnl" />
          <col />
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.f.sum.track")}</th>
            <th>{t("res.f.sum.best")}</th>
            <th>{t("res.f.sum.pnl", { fee: t(`res.x.fee.${s.fee}` as "res.x.fee.vip9"), env: s.env })}</th>
            <th>{t("res.f.sum.reading")}</th>
          </tr>
        </thead>
        <tbody>
          {s.rows.map((row) => {
            const name = trackName(row.track);
            const gap = row.entries.includes(GAP_ENTRY);
            const one = row.pnlR3Vip9.length === 1 ? row.pnlR3Vip9[0] : null;
            return (
              <tr key={row.id} data-row={row.id}>
                <td>
                  <span className="ml-res-rowtag">
                    <span className={`ml-x-swatch ml-f-c-${gap ? "gap" : row.track}`} />
                    <span className="ml-res-strong">
                      {t("res.f.sum.trackName", { n: row.track.replace("track", ""), name: name ? text(name) : row.track })}
                      {gap ? ` · ${t("res.f.kind.gap")}` : ""}
                    </span>
                  </span>
                </td>
                <td className="wrap">{text(row.bestEntryKey)}</td>
                <td className="wrap">
                  {one ? (
                    <Fig>
                      {summaryText(fmt, one.pnl.value)} {one.pnl.ci95 && interval(fmt, one.pnl.ci95, 2)}
                    </Fig>
                  ) : (
                    <Fig>
                      {row.pnlR3Vip9.map((p) => summaryText(fmt, p.pnl.value)).join(" · ")}{" "}
                      <span className="ml-res-muted">({row.pnlR3Vip9.map((p) => m.meta.entries.find((e) => e.id === p.entry)?.base ?? p.entry).join(" / ")})</span>
                    </Fig>
                  )}
                </td>
                <td className="wrap">
                  <Prose textKey={row.readingKey} className="ml-f-sum__reading" />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <ol className="ml-f-conclusions">
        {s.conclusionKeys.map((key) => (
          <li key={key}>
            <Prose textKey={key} className="ml-f-conclusions__text" />
          </li>
        ))}
      </ol>
    </Block>
  );
}

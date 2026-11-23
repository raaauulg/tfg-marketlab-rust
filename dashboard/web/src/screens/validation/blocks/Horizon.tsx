// Horizon (long runs L1–L3 of C99H1: decoupled six-hour blocks) and segments (x_dev, criteria within band per window,
// simulated and real, by period).

import type { ReactElement } from "react";
import type { ValidationBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../kit/Block";
import { useText } from "../kit/data";
import { num, period, unitSuffix } from "../kit/format";
import { VerdictMark } from "../kit/icons";

/** «14 oct 00Z» from «2026-10-14T00Z». */
function startLabel(lang: "es" | "en", iso: string): string {
  const day = new Intl.DateTimeFormat(lang === "es" ? "es-ES" : "en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
    .format(new Date(`${iso.slice(0, 10)}T00:00:00Z`))
    .replace(".", "");
  return `${day} ${iso.slice(11)}`;
}

export function HorizonBlock({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const text = useText();
  const rows = v.horizon.rows.filter((r) => r.model === "c99h1");
  return (
    <Block id="validation-horizon" title={t("res.val.hor.title")} subtitle={t("res.val.hor.subtitle")} sources={v.horizon.source}>
      <table className="ml-res-table ml-val-horizon" data-testid="val-horizon">
        <colgroup>
          <col className="ml-val-horizon__run" />
          <col />
          <col className="ml-val-horizon__n" />
          <col className="ml-val-horizon__n" />
          <col className="ml-val-horizon__bar" />
          <col />
          <col />
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.val.hor.run")}</th>
            <th>{t("res.val.hor.start")}</th>
            <th className="num">{t("res.val.hor.hours")}</th>
            <th className="num">{t("res.val.hor.seeds")}</th>
            <th className="num">{t("res.val.hor.decoupled")}</th>
            <th className="num">{t("res.val.hor.max")}</th>
            <th>{t("res.val.hor.reading")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const reading = v.horizon.readings.find((x) => x.run === r.run);
            const stable = reading?.verdict === "stable";
            return (
              <tr key={r.run} title={reading ? text(reading.textKey) : undefined}>
                <td className="ml-res-strong">{r.run}</td>
                <td>
                  <Fig>{startLabel(lang, r.start)}</Fig>
                </td>
                <td className="num">
                  <Fig>{fmt.integer(r.hours)}</Fig>
                </td>
                <td className="num">
                  <Fig>{fmt.integer(r.seeds)}</Fig>
                </td>
                <td className="num">
                  <span className="ml-val-horizon__dec">
                    <span className="ml-res-bar-track ml-val-horizon__track">
                      <span className="ml-res-bar-fill" style={{ width: `${((100 * r.blocksDecoupled.count) / r.blocksDecoupled.total).toFixed(1)}%` }} />
                    </span>
                    <Fig>{t("res.count", { count: fmt.integer(r.blocksDecoupled.count), total: fmt.integer(r.blocksDecoupled.total) })}</Fig>
                  </span>
                </td>
                <td className="num">
                  <Fig>
                    {num(fmt, r.maxMeanMidVBp, 1)}
                    {unitSuffix(text, "bp")}
                  </Fig>
                </td>
                <td>
                  <span className="ml-res-verdict ml-res-verdict--plain">
                    <VerdictMark verdict={stable ? "holds" : "fails"} />
                    {stable ? t("res.val.hor.stable") : t("res.val.hor.decouples")}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <Prose textKey={v.horizon.readingKey} className="ml-res-note" />
    </Block>
  );
}

export function SegmentsBlock({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const s = v.segments;
  return (
    <Block id="validation-segments" title={t("res.val.seg.title")} subtitle={t("res.val.seg.subtitle")} sources={s.source}>
      <table className="ml-res-table ml-val-segments" data-testid="val-segments">
        <colgroup>
          <col />
          <col className="ml-val-segments__n" />
          <col className="ml-val-segments__x" />
          <col className="ml-val-segments__n" />
          <col className="ml-val-segments__f" />
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.val.seg.segment")}</th>
            <th className="num">{t("res.val.seg.windows")}</th>
            <th className="num">{t("res.val.seg.xdev")}</th>
            <th className="num">{t("res.val.seg.segX")}</th>
            <th className="num">{t("res.val.seg.failing")}</th>
          </tr>
        </thead>
        <tbody>
          {s.xDev.map((r) => (
            <tr key={r.segment} className={r.segment === "all" ? "ml-val-segments__all" : undefined}>
              <td>
                <span className="ml-res-strong">{t(`res.val.seg.${r.segment}` as "res.val.seg.design")}</span>
                {r.period && <Fig className="ml-res-muted"> {period(lang, r.period.from, r.period.to, false)}</Fig>}
              </td>
              <td className="num">
                <Fig>{t("res.val.seg.windowsDays", { windows: fmt.integer(r.windows), days: fmt.integer(r.days) })}</Fig>
              </td>
              <td className="num">
                <Fig>{`${num(fmt, r.xDevSim, 2)} / ${num(fmt, r.xDevReal, 2)}`}</Fig>
              </td>
              <td className="num">
                <Fig>{fmt.integer(r.segmentXDev)}</Fig>
              </td>
              <td className="num" title={r.failingCriteria.join(", ")}>
                <Fig>{fmt.integer(r.failingCriteria.length)}</Fig>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="ml-res-note ml-res-note--muted">
        <Fig>{t("res.val.seg.note", { n: fmt.integer(s.measurableCriteria) })}</Fig>
      </p>
      <Prose textKey={s.readingKey} className="ml-res-note" />
    </Block>
  );
}

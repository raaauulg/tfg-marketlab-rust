// Horizon (long runs L1–L3 of C99H1: decoupled six-hour blocks) and segments: x_dev (criteria within band per window,
// simulated and real, by period), and pass-through, depth and |mid − V| by segment with the tracking and the stability
// of the six-hour windows.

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
    <Block id="validation-segments" title={t("res.val.seg.title")} subtitle={t("res.val.seg.subtitle")} sources={xDevSources(s.source)}>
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

type SegmentSources = ValidationBlock["segments"]["source"];

/** The x_dev table and the text of the section (the other table of the section goes to the detail block). */
const xDevSources = (sources: SegmentSources): SegmentSources => sources.filter((ref) => ref.table === null || ref.table.includes("x_dev"));
const detailSources = (sources: SegmentSources): SegmentSources => sources.filter((ref) => ref.table === null || ref.table.includes("beta"));

const HORIZONS = [
  ["beta1s", 1],
  ["beta10s", 10],
  ["beta60s", 60],
] as const;

/** Pass-through, depth and |mid − V| by segment (design, validation used, out of sample), with tracking and stability. */
export function SegmentDetailBlock({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const s = v.segments;
  const bp = unitSuffix(text, "bp");
  const pair = (sim: number, real: number) => `${num(fmt, sim, 3)} / ${num(fmt, real, 3)}`;
  return (
    <Block
      id="validation-segment-detail"
      title={t("res.val.segd.title")}
      subtitle={t("res.val.segd.subtitle")}
      sources={detailSources(s.source)}
      span="1 / 13"
    >
      <div className="ml-val-segd">
        <table className="ml-res-table ml-val-segd__table" data-testid="val-segment-detail">
          <thead>
            <tr>
              <th>{t("res.val.seg.segment")}</th>
              {HORIZONS.map(([id, seconds]) => (
                <th key={id} className="num">
                  {t("res.val.segd.beta", { horizon: fmt.integer(seconds) })}
                </th>
              ))}
              <th className="num">{t("res.val.segd.depth")}</th>
              <th className="num">{t("res.val.segd.midV")}</th>
              <th className="num">{t("res.val.segd.within", { threshold: num(fmt, s.thresholdBp, 1) })}</th>
            </tr>
          </thead>
          <tbody>
            {s.detail.map((r) => {
              const oos = r.segment === "oos";
              return (
                <tr key={r.segment} className={oos ? "ml-val-segd__oos" : undefined} data-segment={r.segment}>
                  <td className="ml-res-strong">{t(`res.val.seg.${r.segment}` as "res.val.seg.design")}</td>
                  {HORIZONS.map(([id]) => (
                    <td key={id} className="num">
                      <Fig>{pair(r[id].sim, r[id].real)}</Fig>
                    </td>
                  ))}
                  <td className="num">
                    <Fig>{`${num(fmt, r.depthRealOverSim.at1bp, 2)} / ${num(fmt, r.depthRealOverSim.at5bp, 1)} / ${num(fmt, r.depthRealOverSim.at10bp, 1)}`}</Fig>
                  </td>
                  <td className="num">
                    <Fig>{`${num(fmt, r.midVSimBp.median, 2)} / ${num(fmt, r.midVSimBp.max, 2)}${bp}`}</Fig>
                  </td>
                  <td className="num">
                    <Fig>{t("res.count", { count: fmt.integer(r.windowsWithinThreshold.count), total: fmt.integer(r.windowsWithinThreshold.total) })}</Fig>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="ml-val-segd__texts">
          <Prose textKey={s.trackingKey} className="ml-res-note" />
          <Prose textKey={s.stabilityKey} className="ml-res-note ml-res-note--muted" />
        </div>
      </div>
      <p className="ml-res-note ml-res-note--muted">
        <Fig>{t("res.val.segd.note")}</Fig>
      </p>
    </Block>
  );
}

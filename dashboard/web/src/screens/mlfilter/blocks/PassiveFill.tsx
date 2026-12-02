// Block 5: passive fill and adverse selection: the fraction of passive entries that fill, per entry and environment,
// as the track reports publish it (the range «45–78 % / 0.2–27 %» of an earlier summary mixed tracks and is not shown); and the
// fill within 5 s of a passive entry at the touch in development (T3 and T5), measured only in R1 and R2.

import type { ReactElement } from "react";
import type { MlfilterBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { fillPercent } from "../model";

export function PassiveFillBlock({ m }: { m: MlfilterBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const pf = m.acceptance.passiveFill;
  const envs = pf.environments as ("R1" | "R2" | "R3")[];
  const dev = m.topQuantile.passiveFillWithin5s;
  const pct = (fraction: number) => {
    const p = fillPercent(fraction);
    return `${fmt.fixed(p.value, p.decimals)} %`;
  };
  return (
    <Block
      id="filter-passive-fill"
      step={5}
      title={t("res.f.fill.title")}
      subtitle={t("res.f.fill.subtitle")}
      sources={[...m.acceptance.source, ...m.topQuantile.source]}
      span="1 / 7"
    >
      <table className="ml-res-table ml-f-fill" data-testid="filter-passive-fill">
        <colgroup>
          <col className="ml-f-fill__entry" />
          {envs.map((env) => (
            <col key={env} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.f.entry")}</th>
            {envs.map((env) => (
              <th key={env} title={text(`common.env.${env}.definition`)}>
                <span className="ml-res-strong">{env}</span> {t(`res.f.fill.env.${env}` as "res.f.fill.env.R1")}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {pf.byEntry.map((row) => {
            const entry = m.meta.entries.find((e) => e.id === row.entry);
            return (
              <tr key={row.entry} data-entry={row.entry}>
                <td className="ml-f-fill__label">
                  <span className="ml-res-mono ml-res-strong">{row.entry}</span>
                  <span className="ml-res-muted">{entry ? text(entry.nameKey) : ""}</span>
                </td>
                {envs.map((env) => (
                  <td key={env} title={t("res.f.fill.entries", { n: fmt.fixed(row.passiveEntriesPerWindow[env], 1) })}>
                    <span className="ml-f-fill__cell">
                      <span className="ml-res-bar-track ml-f-fill__track">
                        <span className="ml-res-bar-fill" style={{ width: `${Math.min(100, row.fraction[env] * 100).toFixed(1)}%` }} />
                      </span>
                      <Fig strong>{pct(row.fraction[env])}</Fig>
                    </span>
                  </td>
                ))}
              </tr>
            );
          })}
          <tr className="ml-f-fill__dev" data-entry="development">
            <td className="ml-f-fill__label">
              <span className="ml-res-strong">{t("res.f.fill.devBases")}</span>
              <span className="ml-res-muted">{t("res.f.fill.devDetail")}</span>
            </td>
            {envs.map((env) => {
              const d = dev.find((x) => x.env === env);
              if (!d) {
                return (
                  <td key={env}>
                    <span className="ml-res-muted">{t("res.f.fill.notMeasured", { env })}</span>
                  </td>
                );
              }
              return (
                <td key={env}>
                  <span className="ml-f-fill__cell">
                    <span className="ml-res-bar-track ml-f-fill__track">
                      <span className="ml-res-bar-fill ml-f-fill__fill--dev" style={{ width: `${(Math.max(d.T3, d.T5) * 100).toFixed(1)}%` }} />
                    </span>
                    <Fig strong>{`${fmt.fixed(d.T3 * 100, 0)} · ${fmt.fixed(d.T5 * 100, 0)} %`}</Fig>
                  </span>
                </td>
              );
            })}
          </tr>
        </tbody>
      </table>
      <Prose textKey={pf.readingKey} className="ml-res-note" />
      <Prose textKey={m.topQuantile.passiveKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

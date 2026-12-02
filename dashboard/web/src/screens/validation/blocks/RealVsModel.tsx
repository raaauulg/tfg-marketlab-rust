// Real against model: frequencies, costs and impact (model card §3.4). Each cell writes the published data of its row;
// where the card gives the prototype, a rounded headline and the Rust engine, the cell shows the Rust engine (the one
// this terminal runs) and the tooltip lists them all.

import type { ReactElement } from "react";
import type { Datum, ValidationBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose, useFigureSource } from "../kit/Block";
import { useText } from "../kit/data";
import { dataText, datumCore, unitSuffix } from "../kit/format";

/** The data a cell shows: with a Rust figure, only that one. */
export function shownData(data: readonly Datum[]): Datum[] {
  const rust = data.find((d) => d.id === "rust");
  return rust ? [rust] : [...data];
}

export function RealVsModelBlock({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const cell = (data: readonly Datum[]) => {
    const shown = shownData(data);
    const parts: string[] = [];
    // Phrases for the data that are not plain values: «3 de 7 en banda», «20 días reales», «días 0,73–0,81».
    const plain: Datum[] = [];
    for (const d of shown) {
      if (d.id === "within_band" && d.count) parts.push(t("res.val.rvm.withinBand", { v: datumCore(t, fmt, d) }));
      else if (d.id === "real_days" && d.value !== null) parts.push(t("res.val.rvm.realDays", { v: fmt.integer(d.value) }));
      else if (d.id === "range" && d.range) parts.push(t("res.val.rvm.days", { v: datumCore(t, fmt, d) }));
      else plain.push(d);
    }
    const values = dataText(t, text, fmt, plain);
    return [values, ...parts].filter((s) => s !== "").join(" · ");
  };
  const detail = (data: readonly Datum[]) =>
    data.map((d) => `${d.labelKey ? text(d.labelKey) : d.id}: ${datumCore(t, fmt, d)}${d.count ? "" : unitSuffix(text, d.unit)}`).join("\n");
  return (
    <Block id="validation-real-vs-model" title={t("res.val.rvm.title")} subtitle={t("res.val.rvm.subtitle")} sources={v.realVsModel.source} span="1 / 8">
      <RvmTable v={v} cell={cell} detail={detail} />
      <Prose textKey={v.realVsModel.notesKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

function RvmTable({
  v,
  cell,
  detail,
}: {
  v: ValidationBlock;
  cell(data: readonly Datum[]): string;
  detail(data: readonly Datum[]): string;
}): ReactElement {
  const { t } = useI18n();
  const source = useFigureSource();
  const text = useText();
  return (
    <table className="ml-res-table ml-val-rvm" data-testid="val-rvm">
      <colgroup>
        <col />
        <col className="ml-val-rvm__col" />
        <col className="ml-val-rvm__col" />
      </colgroup>
      <thead>
        <tr>
          <th>{t("res.val.rvm.measure")}</th>
          <th>{t("res.val.rvm.model")}</th>
          <th>{t("res.val.rvm.real")}</th>
        </tr>
      </thead>
      <tbody>
        {v.realVsModel.rows.map((row) => (
          <tr key={row.id}>
            <td className="wrap ml-res-ink2">{text(row.labelKey)}</td>
            <td className="wrap" title={`${detail(row.model)}\n${source}`}>
              <Fig strong>{cell(row.model)}</Fig>
            </td>
            <td className="wrap" title={row.real.length > 0 ? `${detail(row.real)}\n${source}` : undefined}>
              {row.real.length > 0 ? <Fig>{cell(row.real)}</Fig> : <span className="ml-res-muted">{t("res.val.rvm.noReal")}</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Out of sample: the pre-registered claims A1–A8 and the domain rule, judged on 83 six-hour windows with the original
// criteria (v1); and, on a separate tab, the post-hoc re-reading with the revised criteria (v2), which is not a
// validation and says so.

import { useState, type ReactElement } from "react";
import type { ValidationBlock, ValidationClaim } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Segmented } from "../../../ui";
import { Block, Fig, Prose } from "../kit/Block";
import { useText } from "../kit/data";
import { datumCore, num, period, unitSuffix } from "../kit/format";
import { VerdictMark, type Verdict } from "../kit/icons";

const VERDICT: Record<ValidationClaim["judgement"], Verdict> = {
  confirmed: "holds",
  confirmed_partial: "holds",
  confirmed_at_threshold: "limit",
  not_confirmed: "fails",
  not_confirmed_marginal: "limit",
  not_evaluable: "none",
};

/** The figure that goes with a judgement at the margin: the tracking ratio of A4, the windows of A8. */
function marginFigure(claim: ValidationClaim): ValidationClaim["headline"][number] | null {
  if (claim.judgement !== "not_confirmed_marginal" && claim.judgement !== "confirmed_at_threshold") return null;
  return claim.headline[0] ?? null;
}

function V1({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  return (
    <table className="ml-res-table ml-val-claims" data-testid="val-claims">
      <colgroup>
        <col className="ml-val-claims__id" />
        <col className="ml-val-claims__text" />
        <col className="ml-val-claims__verdict" />
      </colgroup>
      <tbody>
        {v.claims.rows.map((claim) => {
          const figure = marginFigure(claim);
          const domain = claim.id === "domain";
          return (
            <tr key={claim.id} className={domain ? "ml-val-claims__domain" : undefined} title={text(claim.marginKey)}>
              <td className={domain ? "ml-res-mono" : "ml-res-mono ml-res-ink2"}>{domain ? t("res.val.claims.domain") : claim.id}</td>
              <td className="wrap">{text(claim.claimKey)}</td>
              <td className="num">
                <span className="ml-res-verdict">
                  <VerdictMark verdict={VERDICT[claim.judgement]} />
                  {text(v.claims.judgementLabelKeys[claim.judgement])}
                  {figure && (
                    <Fig className="ml-res-muted">
                      {datumCore(t, fmt, figure)}
                      {figure.count ? "" : unitSuffix(text, figure.unit)}
                    </Fig>
                  )}
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function V2({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const c = v.criteriaV2;
  const claims = [...new Set(c.cells.map((cell) => cell.claim))];
  const cellOf = (claim: string, criteria: "v1" | "v2") => c.cells.find((x) => x.claim === claim && x.model === "1.0" && x.criteria === criteria);
  const reading = (criteria: "v1" | "v2") => c.readings.find((r) => r.model === "1.0" && r.criteria === criteria);
  return (
    <>
      <div className="ml-val-posthoc" role="note">
        <VerdictMark verdict="limit" />
        <Prose textKey={c.warningKey} />
      </div>
      <table className="ml-res-table ml-val-claims" data-testid="val-claims-v2">
        <colgroup>
          <col className="ml-val-claims__id" />
          <col />
          <col />
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.val.claims.claim")}</th>
            <th>{t("res.val.claims.v1col")}</th>
            <th>{t("res.val.claims.v2col")}</th>
          </tr>
        </thead>
        <tbody>
          {claims.map((claim) => (
            <tr key={claim}>
              <td className="ml-res-mono ml-res-ink2">{claim}</td>
              {(["v1", "v2"] as const).map((criteria) => {
                const cell = cellOf(claim, criteria);
                return (
                  <td key={criteria} className="wrap">
                    {cell && (
                      <span className="ml-res-verdict">
                        <VerdictMark verdict={cell.holds ? "holds" : "fails"} />
                        <span>{cell.holds ? t("res.val.claims.holds") : t("res.val.claims.fails")}</span>
                        {cell.detailKey && <Fig className="ml-res-muted">{text(cell.detailKey)}</Fig>}
                        {!cell.detailKey && cell.value !== null && cell.unit && (
                          <Fig className="ml-res-muted">
                            {num(fmt, cell.value)}
                            {unitSuffix(text, cell.unit)}
                          </Fig>
                        )}
                      </span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
          <tr className="ml-val-claims__domain">
            <td className="ml-res-ink2">{t("res.val.claims.reading")}</td>
            {(["v1", "v2"] as const).map((criteria) => {
              const r = reading(criteria);
              return (
                <td key={criteria} className="wrap">
                  {r && <Fig>{text(r.textKey)}</Fig>}
                </td>
              );
            })}
          </tr>
        </tbody>
      </table>
    </>
  );
}

export function ClaimsBlock({ v }: { v: ValidationBlock }): ReactElement {
  const { t, fmt, lang } = useI18n();
  const [view, setView] = useState<"v1" | "v2">("v1");
  const oos = v.status.outOfSample;
  const sources = view === "v1" ? v.claims.source : v.criteriaV2.source;
  return (
    <Block id="validation-claims" title={t("res.val.claims.title")} sources={sources} span="8 / 13">
      <div className="ml-val-claims__bar">
        <Segmented<"v1" | "v2">
          label={t("res.val.claims.view")}
          value={view}
          options={[
            { value: "v1", label: t("res.val.claims.v1") },
            { value: "v2", label: t("res.val.claims.v2") },
          ]}
          onChange={setView}
          size="bar"
          testId="val-claims-view"
        />
        <Fig className="ml-res-muted">{t("res.val.claims.windows", { windows: fmt.integer(oos.windows), period: period(lang, oos.period.from, oos.period.to) })}</Fig>
      </div>
      {view === "v1" ? <V1 v={v} /> : <V2 v={v} />}
      <Prose textKey={view === "v1" ? v.claims.bootstrapNoteKey : v.criteriaV2.readingKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

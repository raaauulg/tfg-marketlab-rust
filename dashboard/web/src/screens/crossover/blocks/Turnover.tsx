// Turnover against P&L (VIP9, R3): the strategies by tercile of turnover (log10 of the mean notional traded per
// window), with the loss in R3 on a log scale and Spearman's ρ(R2, R3) inside each tercile. Published for VIP9 only.

import type { ReactElement } from "react";
import type { FeeId, XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Fig, Prose } from "../../validation/kit/Block";
import { useText } from "../../validation/kit/data";
import { num } from "../../validation/kit/format";

/** Width of the turnover bar: log10 of the notional from 4 to 7.8, as a share of the track. */
export const turnoverWidth = (log10: number): number => Math.max(0, Math.min(1, (log10 - 4) / 3.8));
/** Width of the loss bar: log10(1 + |PnL|) over 4. */
export const lossWidth = (pnl: number): number => Math.min(1, Math.log10(1 + Math.abs(pnl)) / 4);

export function TurnoverBlock({ x, fee }: { x: XoverBlock; fee: FeeId }): ReactElement {
  const { t, fmt } = useI18n();
  const text = useText();
  const tv = x.turnover;
  const bp = text("common.unit.bp");
  const feeName = t(`res.x.fee.${tv.fee}` as "res.x.fee.vip9");
  return (
    <Block
      id="crossover-turnover"
      title={t("res.x.turn.title")}
      subtitle={t("res.x.turn.subtitle", { fee: feeName })}
      sources={tv.source}
      span="8 / 13"
      toolbar={fee !== tv.fee ? <span className="ml-x-fixed">{t("res.x.fixedFee", { fee: feeName })}</span> : undefined}
    >
      <table className="ml-res-table ml-x-turn" data-testid="xover-turnover">
        <colgroup>
          <col className="ml-x-turn__id" />
          <col />
          <col />
        </colgroup>
        <thead>
          <tr>
            <th>{t("res.x.strategy")}</th>
            <th>
              {t("res.x.turn.turnover")} <span className="ml-res-muted">{t("res.x.turn.turnoverUnit")}</span>
            </th>
            <th>
              {t("res.x.turn.loss")} <span className="ml-res-muted">{t("res.x.turn.lossUnit")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {tv.terciles.map((tercile) => {
            const members = tercile.members
              .map((id) => tv.rows.find((r) => r.strategy === id))
              .filter((r): r is XoverBlock["turnover"]["rows"][number] => r !== undefined)
              .sort((a, b) => a.log10NotionalR3 - b.log10NotionalR3);
            return [
              <tr key={tercile.id} className="is-group">
                <td colSpan={3}>
                  <span className="ml-res-strong">{text(tercile.nameKey)}</span>{" "}
                  <span className="ml-res-muted">{t("res.x.turn.within")}</span> <Fig strong>{num(fmt, tercile.spearmanR2R3, 2)}</Fig>
                </td>
              </tr>,
              ...members.map((r) => {
                const none = r.log10NotionalR3 === 0;
                return (
                  <tr key={r.strategy} data-strategy={r.strategy}>
                    <td>
                      <span className="ml-res-rowtag">
                        <span className={`ml-x-swatch ml-res-c-${r.family}`} />
                        <span className="ml-res-mono">{r.strategy}</span>
                      </span>
                    </td>
                    <td>
                      <span className="ml-x-turn__bar">
                        <span className="ml-x-turn__fill ml-x-turn__fill--turn" style={{ width: `${(turnoverWidth(r.log10NotionalR3) * 72).toFixed(1)}%` }} />
                        <Fig>{none ? t("res.x.turn.none") : num(fmt, r.log10NotionalR3, 2)}</Fig>
                      </span>
                    </td>
                    <td>
                      <span className="ml-x-turn__bar">
                        <span className="ml-x-turn__fill" style={{ width: `${(lossWidth(r.pnlR3Bp) * 72).toFixed(1)}%` }} />
                        <Fig>{`${r.pnlR3Bp === 0 ? fmt.fixed(0, 0) : fmt.fixed(Math.round(r.pnlR3Bp), 0)} ${bp}`}</Fig>
                      </span>
                    </td>
                  </tr>
                );
              }),
            ];
          })}
        </tbody>
      </table>
      <Prose textKey={tv.readingKey} className="ml-res-note" />
      <Prose textKey={tv.postFreezeNoteKey} className="ml-res-note ml-res-note--muted" />
    </Block>
  );
}

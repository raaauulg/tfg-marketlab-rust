// The chip of the fixed instant in the session bar: «Instante 00:14:27,3 · ✕», on the market screen, in every
// layout. The ✕ (or Esc) lets the instant go and the panels follow the session again.

import type { ReactElement } from "react";
import { useI18n } from "../i18n";
import { releaseInstant, useInstant } from "../panels/shared/instant";
import { CloseIcon, PinIcon } from "../ui";
import { useUi } from "./uiState";
import "./instant.css";

export function InstantChip(): ReactElement | null {
  const { t, fmt } = useI18n();
  const tNs = useInstant((state) => state.tNs);
  const screen = useUi((state) => state.screen);
  if (tNs === null || screen !== "mercado") return null;
  const clock = fmt.clock(tNs, 1);
  return (
    <span className="ml-instant-chip" title={t("instant.chipTitle", { clock })} data-testid="instant-chip">
      <PinIcon size={11} className="ml-instant-chip__icon" />
      <span className="ml-instant-chip__text" data-testid="instant-chip-text">
        {t("instant.chip", { clock })}
      </span>
      <span className="ml-instant-chip__sep" aria-hidden="true">
        ·
      </span>
      <button type="button" className="ml-icon-btn ml-instant-chip__close" aria-label={t("instant.release")} title={t("instant.release")} onClick={releaseInstant} data-testid="instant-release">
        <CloseIcon size={10} />
      </button>
    </span>
  );
}

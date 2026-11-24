// The mark of the Laboratorio's test double in the session bar: while the page runs on it (a build for the tests
// or development, with `?labdouble=1`), every screen says that its data are made up.

import type { ReactElement } from "react";
import { useApp } from "../../app/appState";
import { useI18n } from "../../i18n";
import { WarningIcon } from "../../ui";
import "./lab.css";

/** What the double says it is in `hello.server`. */
export const DOUBLE_SERVER = "marketlab-dash (double)";

export function DoubleBadge(): ReactElement | null {
  const { t } = useI18n();
  const server = useApp((state) => state.hello?.server);
  if (server !== DOUBLE_SERVER) return null;
  return (
    <span className="ml-lab-double" title={t("lab.double.title")} data-testid="lab-double-badge">
      <WarningIcon size={11} />
      {t("lab.double.badge")}
    </span>
  );
}

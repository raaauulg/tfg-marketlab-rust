import type { ReactElement, ReactNode, RefObject } from "react";
import { useI18n, type MessageKey } from "../../i18n";
import { HelpButton } from "../../ui";
import { usePanelHelp } from "./help";
import "./panel.css";

export interface PanelFrameProps {
  /** Identifier of the panel plugin; also the key of its help. */
  panelId: string;
  title: MessageKey;
  /** Controls of the panel, in one row above its content. */
  toolbar?: ReactNode;
  /** Status line shown in the footer; without it the panel has no footer. */
  status?: ReactNode;
  /** Container the renderer draws into. */
  bodyRef: RefObject<HTMLDivElement | null>;
  children?: ReactNode;
}

/**
 * The frame of a panel: header (its controls and the help), body and footer (status). Every panel is an
 * instance of this one component, so the anatomy of a panel changes in a single place.
 */
export function PanelFrame({ panelId, title, toolbar, status, bodyRef, children }: PanelFrameProps): ReactElement {
  const { t, lang } = useI18n();
  const help = usePanelHelp(panelId, t(title), lang);
  return (
    <div className="ml-panel" data-testid={`panel-${panelId}`}>
      <div className="ml-panel__header">
        {toolbar}
        <span className="ml-panel__spacer" />
        <HelpButton label={t("panel.help")} content={help} />
      </div>
      <div className="ml-panel__body" ref={bodyRef}>
        {children}
      </div>
      {status !== undefined && <div className="ml-panel__footer">{status}</div>}
    </div>
  );
}

import { useContext, useEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { useApp } from "../../app/appState";
import { useUi } from "../../app/uiState";
import { useI18n, type MessageKey } from "../../i18n";
import { HelpButton } from "../../ui";
import { badgeOf, missingCaps, type CapName } from "./caps";
import { FeedStoreContext } from "./context";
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
  /** A key that must not cover the content (a `Legend` with `edge="strip"`): a strip between body and footer. */
  strip?: ReactNode;
  /** Container the renderer draws into. */
  bodyRef: RefObject<HTMLDivElement | null>;
  /**
   * What the panel needs from its feed. When the feed lacks any of it, the body says so in a sentence instead
   * of staying empty.
   */
  requires?: readonly CapName[];
  children?: ReactNode;
}

/** The badge that names the feed a panel shows: SIM, REAL, or A / B when two worlds are compared. */
function SourceBadge(): ReactElement | null {
  const store = useContext(FeedStoreContext);
  const hello = useApp((state) => state.hello);
  const t = useI18n((state) => state.t);
  if (!store) return null;
  const feeds = hello?.session.feeds ?? [store.feed];
  const kind = badgeOf(store.feed, feeds);
  return (
    <span className={`ml-panel__badge ml-panel__badge--${kind}`} title={t("panel.badge.title", { label: store.feed.label })} data-testid="source-badge">
      {t(`panel.badge.${kind}`)}
    </span>
  );
}

/**
 * The frame of a panel: header (the source badge, its controls and the help), body and footer (status).
 * Every panel is an instance of this one component, so the anatomy of a panel changes in a single place.
 */
export function PanelFrame({ panelId, title, toolbar, status, strip, bodyRef, requires, children }: PanelFrameProps): ReactElement {
  const { t, lang } = useI18n();
  const help = usePanelHelp(panelId, t(title), lang);
  const store = useContext(FeedStoreContext);
  const [helpOpen, setHelpOpen] = useState(false);

  // The `?` key toggles the help of the active panel.
  const helpRequest = useUi((state) => state.helpRequest);
  const seen = useRef(helpRequest?.nonce ?? 0);
  useEffect(() => {
    if (!helpRequest || helpRequest.nonce === seen.current) return;
    seen.current = helpRequest.nonce;
    if (helpRequest.panelId === panelId) setHelpOpen((open) => !open);
  }, [helpRequest, panelId]);

  const missing = store ? missingCaps(store.feed, requires) : [];
  return (
    <div className="ml-panel" data-testid={`panel-${panelId}`}>
      <div className="ml-panel__header">
        <SourceBadge />
        {toolbar}
        <span className="ml-panel__spacer" />
        <HelpButton label={t("panel.help")} content={help} open={helpOpen} onOpenChange={setHelpOpen} />
      </div>
      <div className="ml-panel__body" ref={bodyRef}>
        {children}
        {missing.length > 0 && store && (
          <p className="ml-panel__message" data-testid="panel-unavailable">
            {t("panel.unavailable", {
              source: store.feed.label,
              what: missing.map((name) => t(`caps.${name}`)).join(", "),
            })}
          </p>
        )}
      </div>
      {strip}
      {status !== undefined && <div className="ml-panel__footer">{status}</div>}
    </div>
  );
}

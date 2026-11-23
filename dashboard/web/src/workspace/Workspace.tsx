// The dockable workspace: the registered panels, placed by a saved layout.

import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type DockviewTheme } from "dockview-react";
import "dockview-react/dist/styles/dockview.css";
import { useEffect, useMemo, useRef, type FunctionComponent, type ReactElement } from "react";
import { useUi } from "../app/uiState";
import { useI18n } from "../i18n";
import { PANELS } from "../panels";
import { readTheme } from "../ui";
import { panelsOf, type SavedLayout } from "./layouts";
import "./workspace.css";

/** The look of the dock comes from the tokens: the class carries the colours and the gap is the hairline. */
function dockTheme(): DockviewTheme {
  return {
    name: "marketlab",
    className: "dockview-theme-marketlab",
    colorScheme: "dark",
    gap: readTheme().hairline,
    dndOverlayMounting: "absolute",
    dndPanelOverlay: "group",
  };
}

/**
 * Applies a saved layout. A layout that names a panel this build does not have is not applied (the panels
 * are then stacked as tabs), and a registered panel the layout does not place joins the last group as a tab,
 * so a new plugin shows up without touching the layouts.
 */
function applyLayout(api: DockviewApi, layout: SavedLayout): void {
  const placed = panelsOf(layout);
  if (placed.every((id) => PANELS.has(id))) {
    api.fromJSON(layout.dockview);
  } else {
    console.warn(`layout "${layout.id}" names panels that are not registered; falling back to tabs`);
  }
  let anchor = api.panels[api.panels.length - 1]?.id;
  for (const id of PANELS.keys()) {
    if (api.getPanel(id)) continue;
    // Joins as a background tab: the panels the layout places stay in view.
    api.addPanel({ id, component: id, inactive: true, ...(anchor ? { position: { referencePanel: anchor, direction: "within" as const } } : {}) });
    anchor = id;
  }
}

/**
 * The dockable workspace of a screen. Changing `layout` rearranges the panels in place: the panels are
 * mounted again, but the session and its stores are not touched.
 */
export function Workspace({ layout }: { layout: SavedLayout }): ReactElement {
  const t = useI18n((state) => state.t);
  const apiRef = useRef<DockviewApi | null>(null);
  const appliedRef = useRef<string | null>(null);
  const theme = useMemo(dockTheme, []);
  const components = useMemo(() => {
    const out: Record<string, FunctionComponent> = {};
    for (const [id, plugin] of PANELS) {
      const Panel = plugin.Component;
      out[id] = () => <Panel />;
    }
    return out;
  }, []);

  /** Tab titles come from the dictionary and follow the interface language. */
  const setTitles = (api: DockviewApi): void => {
    for (const [id, plugin] of PANELS) api.getPanel(id)?.api.setTitle(t(plugin.title));
  };

  useEffect(() => {
    if (apiRef.current) setTitles(apiRef.current);
    // `setTitles` only depends on `t`.
  }, [t]);

  useEffect(() => {
    const api = apiRef.current;
    if (!api || appliedRef.current === layout.id) return;
    appliedRef.current = layout.id;
    applyLayout(api, layout);
    setTitles(api);
    // `setTitles` only depends on `t`.
  }, [layout]);

  // A request to bring a panel into view: its tab becomes the active one of its group.
  const showRequest = useUi((state) => state.showRequest);
  useEffect(() => {
    if (showRequest) apiRef.current?.getPanel(showRequest.panelId)?.api.setActive();
  }, [showRequest]);

  const onReady = (event: DockviewReadyEvent): void => {
    apiRef.current = event.api;
    appliedRef.current = layout.id;
    applyLayout(event.api, layout);
    setTitles(event.api);
    const setActive = useUi.getState().setActivePanel;
    setActive(event.api.activePanel?.id ?? null);
    event.api.onDidActivePanelChange((change) => setActive(change.panel?.id ?? null));
  };

  return (
    <div className="ml-workspace" data-testid="workspace" data-layout={layout.id}>
      <DockviewReact components={components} onReady={onReady} theme={theme} />
    </div>
  );
}

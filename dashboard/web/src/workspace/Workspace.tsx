// The dockable workspace: the registered panels, placed by a saved layout.

import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type DockviewTheme } from "dockview-react";
import "dockview-react/dist/styles/dockview.css";
import { useEffect, useMemo, useRef, type FunctionComponent, type ReactElement } from "react";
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
    api.addPanel({ id, component: id, ...(anchor ? { position: { referencePanel: anchor, direction: "within" as const } } : {}) });
    anchor = id;
  }
}

export function Workspace({ layout }: { layout: SavedLayout }): ReactElement {
  const t = useI18n((state) => state.t);
  const apiRef = useRef<DockviewApi | null>(null);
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

  const onReady = (event: DockviewReadyEvent): void => {
    apiRef.current = event.api;
    applyLayout(event.api, layout);
    setTitles(event.api);
  };

  return (
    <div className="ml-workspace" data-testid="workspace" data-layout={layout.id}>
      <DockviewReact components={components} onReady={onReady} theme={theme} />
    </div>
  );
}

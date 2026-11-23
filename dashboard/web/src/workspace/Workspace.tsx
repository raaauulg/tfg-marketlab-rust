// The dockable workspace: the registered panels, placed by a layout.

import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
} from "dockview-react";
import "dockview-react/dist/styles/dockview.css";
import { useEffect, useMemo, useRef, useState, type FunctionComponent, type ReactElement } from "react";
import { useUi } from "../app/uiState";
import { useI18n } from "../i18n";
import { PANELS } from "../panels";
import { CloseIcon, GripIcon, readTheme } from "../ui";
import { DockContext, FLOAT_SIZE, useDock, type DockHandle } from "./dock";
import { buildLayout, type LayoutSpec } from "./layouts";
import { PanelBoundary } from "./PanelBoundary";
import "./workspace.css";

/** The look of the dock comes from the tokens: the class carries the colours; the gap is the hairline, or the
 * gap between cards. */
function dockTheme(cards: boolean): DockviewTheme {
  const theme = readTheme();
  return {
    name: "marketlab",
    className: "dockview-theme-marketlab",
    colorScheme: "dark",
    gap: cards ? theme.cardGap : theme.hairline,
    dndOverlayMounting: "absolute",
    dndPanelOverlay: "group",
  };
}

interface FloatingBox {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The panels that float, with their boxes relative to the workspace. */
function floatingBoxes(api: DockviewApi): FloatingBox[] {
  const out: FloatingBox[] = [];
  for (const group of api.groups) {
    if (group.api.location.type !== "floating") continue;
    const host = group.element.closest(".dv-dockview")?.getBoundingClientRect();
    const box = group.element.getBoundingClientRect();
    for (const panel of group.panels) {
      out.push({
        id: panel.id,
        left: host ? box.left - host.left : 24,
        top: host ? box.top - host.top : 24,
        width: Math.max(box.width, 160),
        height: Math.max(box.height, 120),
      });
    }
  }
  return out;
}

/**
 * Groups with a single panel in the grid show no dock header: the frame of the panel draws its own. Tabs and
 * floating windows keep it (the tabs, the handle that moves the window).
 */
function normaliseHeaders(api: DockviewApi): void {
  for (const group of api.groups) {
    const hide = group.api.location.type === "grid" && group.panels.length <= 1;
    if (group.header.hidden !== hide) group.header.hidden = hide;
  }
  useDock.getState().setFloating(api.groups.filter((group) => group.api.location.type !== "grid").flatMap((group) => group.panels.map((panel) => panel.id)));
}

/**
 * Applies a layout at the present size of the workspace. Panels this build does not have are left out; the
 * panels that floated keep floating where they were (a change of layout does not touch them).
 */
function applyLayout(api: DockviewApi, spec: LayoutSpec, keepFloating: readonly FloatingBox[]): void {
  const theme = readTheme();
  api.updateOptions({ theme: dockTheme(spec.cards === true) });
  const gap = spec.cards ? theme.cardGap : theme.hairline;
  const built = buildLayout(spec, Math.max(320, api.width), Math.max(240, api.height), (id) => PANELS.has(id), gap);
  api.fromJSON(built.dockview);
  for (const { groupId, axis, px } of built.fixed) {
    const group = api.getGroup(groupId);
    if (!group) continue;
    if (axis === "height") {
      group.api.setConstraints({ minimumHeight: px, maximumHeight: px });
      group.api.setSize({ height: px });
    } else {
      group.api.setConstraints({ minimumWidth: px, maximumWidth: px });
      group.api.setSize({ width: px });
    }
  }
  for (const box of keepFloating) {
    if (!PANELS.has(box.id)) continue;
    const panel = api.getPanel(box.id) ?? api.addPanel({ id: box.id, component: box.id });
    api.addFloatingGroup(panel, { position: { left: box.left, top: box.top }, width: box.width, height: box.height });
  }
  normaliseHeaders(api);
}

/** The tab of a panel in a group with several panels or in a floating window. */
function DockTab({ api }: IDockviewPanelHeaderProps): ReactElement {
  const t = useI18n((state) => state.t);
  const [floating, setFloating] = useState(api.location.type !== "grid");
  const [title, setTitle] = useState(api.title ?? api.id);
  useEffect(() => {
    const subscriptions = [api.onDidLocationChange((event) => setFloating(event.location.type !== "grid")), api.onDidTitleChange((event) => setTitle(event.title))];
    return () => subscriptions.forEach((subscription) => subscription.dispose());
  }, [api]);
  return (
    <span className={`ml-dock-tab${floating ? " ml-dock-tab--floating" : ""}`} data-testid={`tab-${api.id}`}>
      {floating && <GripIcon className="ml-dock-tab__grip" />}
      <span className="ml-dock-tab__title">{title}</span>
      {floating && <span className="ml-dock-tab__chip">{t("dock.floating")}</span>}
    </span>
  );
}

/** Actions on the right of a floating window: put the panel back in its place. */
function DockActions({ group, api }: IDockviewHeaderActionsProps): ReactElement | null {
  const t = useI18n((state) => state.t);
  const [floating, setFloating] = useState(group.api.location.type !== "grid");
  useEffect(() => {
    const subscription = group.api.onDidLocationChange((event) => setFloating(event.location.type !== "grid"));
    return () => subscription.dispose();
  }, [group]);
  if (!floating) return null;
  const close = (): void => {
    for (const panel of group.panels) useDock.getState().requestDock(panel.id);
  };
  void api;
  return (
    <span className="ml-dock-actions">
      <button type="button" className="ml-icon-btn" aria-label={t("dock.close")} title={t("dock.close")} onClick={close} data-testid="floating-close">
        <CloseIcon />
      </button>
    </span>
  );
}

/**
 * The dockable workspace of a screen. Changing `layout` rearranges the panels in place: the panels are
 * mounted again, but the session and its stores are not touched, and the floating windows stay.
 */
export function Workspace({ layout }: { layout: LayoutSpec }): ReactElement {
  const t = useI18n((state) => state.t);
  const apiRef = useRef<DockviewApi | null>(null);
  const appliedRef = useRef<string | null>(null);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const theme = useMemo(() => dockTheme(layout.cards === true), []);
  const components = useMemo(() => {
    const out: Record<string, FunctionComponent<IDockviewPanelProps>> = {};
    for (const [id, plugin] of PANELS) {
      const Panel = plugin.Component;
      out[id] = ({ api, containerApi }: IDockviewPanelProps) => {
        const handle = useMemo<DockHandle>(() => ({ api, containerApi }), [api, containerApi]);
        return (
          <DockContext.Provider value={handle}>
            <PanelBoundary panelId={id}>
              <Panel />
            </PanelBoundary>
          </DockContext.Provider>
        );
      };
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
    applyLayout(api, layout, floatingBoxes(api));
    setTitles(api);
    // `setTitles` only depends on `t`.
  }, [layout]);

  // A request to bring a panel into view: its tab becomes the active one of its group; a panel the layout
  // does not place opens in a floating window.
  const showRequest = useUi((state) => state.showRequest);
  useEffect(() => {
    if (showRequest) openPanel(apiRef.current, showRequest.panelId);
  }, [showRequest]);
  const openRequest = useDock((state) => state.openRequest);
  useEffect(() => {
    if (openRequest) openPanel(apiRef.current, openRequest.panelId);
  }, [openRequest]);

  // A floating panel goes back to its place: the layout is applied again with the other floating windows.
  const dockRequest = useDock((state) => state.dockRequest);
  useEffect(() => {
    const api = apiRef.current;
    if (!api || !dockRequest) return;
    applyLayout(api, layoutRef.current, floatingBoxes(api).filter((box) => box.id !== dockRequest.panelId));
    setTitles(api);
  }, [dockRequest]);

  function openPanel(api: DockviewApi | null, panelId: string): void {
    if (!api || !PANELS.has(panelId)) return;
    const existing = api.getPanel(panelId);
    if (existing) {
      existing.api.setActive();
      return;
    }
    const panel = api.addPanel({ id: panelId, component: panelId, title: t(PANELS.get(panelId)!.title) });
    const left = Math.max(8, Math.round((api.width - FLOAT_SIZE.width * 1.4) / 2));
    const top = Math.max(8, Math.round((api.height - FLOAT_SIZE.height * 1.4) / 2));
    api.addFloatingGroup(panel, { position: { left, top }, width: Math.round(FLOAT_SIZE.width * 1.4), height: Math.round(FLOAT_SIZE.height * 1.4) });
    normaliseHeaders(api);
  }

  const onReady = (event: DockviewReadyEvent): void => {
    apiRef.current = event.api;
    appliedRef.current = layoutRef.current.id;
    applyLayout(event.api, layoutRef.current, []);
    setTitles(event.api);
    const setActive = useUi.getState().setActivePanel;
    setActive(event.api.activePanel?.id ?? null);
    event.api.onDidActivePanelChange((change) => setActive(change.panel?.id ?? null));
    event.api.onDidLayoutChange(() => normaliseHeaders(event.api));
    // `?open=<panel>` opens a panel in a floating window from the start (links into a panel, the visual tests).
    const requested = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("open");
    if (requested) for (const id of requested.split(",")) openPanel(event.api, id);
  };

  return (
    <div className="ml-workspace" data-testid="workspace" data-layout={layout.id}>
      <DockviewReact
        components={components}
        defaultTabComponent={DockTab}
        rightHeaderActionsComponent={DockActions}
        onReady={onReady}
        theme={theme}
        floatingGroupDragHandle="tabbar"
      />
    </div>
  );
}

// The drawer of «Línea de tiempo»: one bar of tabs under the lanes (agents, latencies, alerts, own desk), each
// with a summary of its panel, and a button that opens the drawer to show the panel of the chosen tab. The
// panels are the ones of the other layouts, embedded; a panel this build does not have shows its summary only.

import { useContext, useEffect, useState, type ReactElement } from "react";
import { useAlertLog } from "../../alerts/store";
import { useI18n, type Formatters, type MessageKey, type Translate } from "../../i18n";
import { ChevronIcon, ChevronUpIcon, readTheme } from "../../ui";
import { DockContext, EmbeddedContext } from "../../workspace/dock";
import { useFeedStore, usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import { PANELS } from "../index";
import "./market-drawer.css";

type TabId = "agents" | "latency" | "alerts" | "desk";

const TABS: ReadonlyArray<{ id: TabId; title: MessageKey; panels: readonly string[] }> = [
  { id: "agents", title: "panel.drawer.agents", panels: ["flow-by-agent", "inventory-pnl"] },
  { id: "latency", title: "panel.drawer.latency", panels: ["latency"] },
  { id: "alerts", title: "panel.drawer.alerts", panels: ["alerts"] },
  { id: "desk", title: "panel.drawer.desk", panels: ["desk"] },
];

/** A latency in ns, in the unit that reads best. */
function duration(fmt: Formatters, t: Translate, ns: number): string {
  if (ns < 1e6) return `${fmt.integer(ns / 1e3)} ${t("unit.us")}`;
  if (ns < 1e9) return `${fmt.integer(ns / 1e6)} ${t("unit.ms")}`;
  return `${fmt.fixed(ns / 1e9, 1)} ${t("unit.s")}`;
}

/** The summary of each tab, read from the store and the alert log. */
function useSummaries(): Record<TabId, string> {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const firings = useAlertLog((state) => state.firings);
  const polled = usePolled(() => {
    const agents = store.agents;
    if (!agents) return "";
    let lo = Infinity;
    let hi = -Infinity;
    for (const group of agents.groups) {
      if (agents.latency.count(group.g, 0) === 0) continue;
      const median = agents.latency.quantileNs(group.g, 0, 0.5);
      if (!Number.isFinite(median)) continue;
      lo = Math.min(lo, median);
      hi = Math.max(hi, median);
    }
    const seats = agents.desk.seats.length;
    return `${lo}|${hi}|${seats}`;
  }, 1000);
  const agents = store.agents;
  const [lo, hi, seats] = polled ? polled.split("|").map(Number) : [Number.NaN, Number.NaN, 0];
  const count = agents ? agents.groups.reduce((sum, group) => sum + group.count, 0) : 0;
  const feedFirings = firings.filter((firing) => firing.feed === store.feed.feed);
  const active = feedFirings.filter((firing) => firing.endNs === undefined).length;
  return {
    agents: agents
      ? t("panel.drawer.agentsSummary", {
          n: fmt.integer(count),
          groups: t(agents.groups.length === 1 ? "panel.drawer.groups.one" : "panel.drawer.groups.other", { n: fmt.integer(agents.groups.length) }),
        })
      : t("panel.drawer.noAgents"),
    latency: Number.isFinite(lo) ? t("panel.drawer.latencySummary", { lo: duration(fmt, t, lo), hi: duration(fmt, t, hi) }) : t("panel.drawer.noData"),
    alerts: t("panel.drawer.alertsSummary", {
      firings: t(feedFirings.length === 1 ? "panel.drawer.firings.one" : "panel.drawer.firings.other", { n: fmt.integer(feedFirings.length) }),
      active: t(active === 1 ? "panel.drawer.active.one" : "panel.drawer.active.other", { n: fmt.integer(active) }),
    }),
    desk: seats > 0 ? t(seats === 1 ? "panel.drawer.deskSeats.one" : "panel.drawer.deskSeats.other", { n: fmt.integer(seats) }) : t("panel.drawer.noSeat"),
  };
}

function MarketDrawerPanel(): ReactElement {
  const { t } = useI18n();
  const dock = useContext(DockContext);
  const [tab, setTab] = useState<TabId>("agents");
  const [open, setOpen] = useState(false);
  const summaries = useSummaries();

  // The drawer is a bar of the layout: opening it gives its group the height of an open drawer.
  useEffect(() => {
    if (!dock) return;
    const theme = readTheme();
    const height = open ? theme.drawerOpenHeight : theme.drawerBarHeight;
    try {
      const group = dock.api.group;
      if (dock.api.location.type !== "grid") return;
      group.api.setConstraints({ minimumHeight: height, maximumHeight: height });
      group.api.setSize({ height });
    } catch {
      // The panel is being moved between groups.
    }
  }, [dock, open]);

  const current = TABS.find((candidate) => candidate.id === tab)!;
  const panels = current.panels.map((id) => PANELS.get(id)).filter((plugin): plugin is PanelPlugin => plugin !== undefined);

  return (
    <PanelFrame panelId={plugin.id} title={plugin.title} bare>
      <div className="ml-drawer" data-open={open ? "" : undefined}>
        <div className="ml-drawer__bar">
          <div className="ml-drawer__tabs" role="tablist" aria-label={t("panel.drawer.tabs")}>
            {TABS.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                role="tab"
                aria-selected={candidate.id === tab}
                className="ml-drawer__tab"
                onClick={() => {
                  if (candidate.id === tab) setOpen(!open);
                  else {
                    setTab(candidate.id);
                    setOpen(true);
                  }
                }}
                data-testid={`drawer-tab-${candidate.id}`}
              >
                {candidate.id === "desk" && <span className="ml-drawer__own" />}
                <span className="ml-drawer__tab-name">{t(candidate.title)}</span>
                <span className="ml-drawer__summary">{summaries[candidate.id]}</span>
              </button>
            ))}
          </div>
          <span className="ml-panel__spacer" />
          <button type="button" className="ml-drawer__toggle" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="drawer-toggle">
            <span>{t(open ? "panel.drawer.close" : "panel.drawer.open")}</span>
            {open ? <ChevronIcon /> : <ChevronUpIcon />}
          </button>
        </div>
        {open && (
          <div className="ml-drawer__body" data-count={panels.length}>
            <EmbeddedContext.Provider value={true}>
              {panels.map((embedded) => (
                <div className="ml-drawer__panel" key={embedded.id}>
                  <embedded.Component />
                </div>
              ))}
            </EmbeddedContext.Provider>
            {panels.length === 0 && <p className="ml-panel__message">{t("panel.drawer.missing")}</p>}
          </div>
        )}
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "market-drawer",
  title: "panel.drawer.title",
  Component: MarketDrawerPanel,
};

export default plugin;

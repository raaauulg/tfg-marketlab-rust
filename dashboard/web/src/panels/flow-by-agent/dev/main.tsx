// Test page of the agent panels, for screenshots and manual checks: the synthetic market with some minutes of
// history and the five panels (flow by agent, inventory and P&L, latency, perpetual vs spot, own desk).
//
//   npx vite --host 127.0.0.1 --port 8504 --strictPort
//   http://127.0.0.1:8504/src/panels/flow-by-agent/dev/index.html?lang=es&prefill=600&paused=1
//
// Query parameters: lang, seed, prefill (simulated seconds generated before going live), paused=1,
// narrow=1 (one column 480 px wide), panels=<id>,<id> (which panels; all five by default), desk=1 (a session
// with a desk seat: part of the trades go to the desk, which has two resting orders and takes cancellations),
// marks=0 (no demonstration mark).

import { StrictMode, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "../../../app/appState";
import { useMarks } from "../../../core/marks";
import { SyntheticSource } from "../../../core/sources";
import { useI18n } from "../../../i18n";
import { PANELS } from "../../index";
import { FeedStoreContext } from "../../shared/context";
import "../../../ui/base.css";
import { DeskDemoSource } from "./deskDemo";
import "./dev.css";

const params = new URLSearchParams(window.location.search);
const ALL = ["flow-by-agent", "perp-spot", "inventory-pnl", "latency", "desk"];
const panels = (params.get("panels") ?? ALL.join(",")).split(",").filter((id) => ALL.includes(id));

function Page(): ReactElement {
  const store = useApp((state) => state.store);
  const t = useI18n((state) => state.t);
  if (!store) return <p className="ml-agents-dev__waiting">{t("app.loading")}</p>;
  const layout = params.get("narrow") === "1" ? " ml-agents-dev--narrow" : panels.length === 1 ? " ml-agents-dev--single" : "";
  return (
    <FeedStoreContext.Provider value={store}>
      <div className={`ml-agents-dev${layout}`} data-testid="agents-dev">
        {panels.map((id) => {
          const plugin = PANELS.get(id);
          if (!plugin) return null;
          const Component = plugin.Component;
          return (
            <div key={id} className={`ml-agents-dev__cell ml-agents-dev__cell--${id}`}>
              <Component />
            </div>
          );
        })}
      </div>
    </FeedStoreContext.Provider>
  );
}

async function boot(): Promise<void> {
  document.documentElement.lang = useI18n.getState().lang;
  try {
    await Promise.race([document.fonts.load('400 11px "Inter Variable"'), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {
    // The fallback typeface is acceptable.
  }
  const root = document.getElementById("root");
  if (!root) throw new Error("missing #root");
  createRoot(root).render(
    <StrictMode>
      <Page />
    </StrictMode>,
  );
  const number = (name: string, fallback: number): number => {
    const value = Number(params.get(name));
    return params.has(name) && Number.isFinite(value) ? value : fallback;
  };
  const prefill = number("prefill", 600);
  const options = { seed: number("seed", 1), prefillSeconds: prefill, startPaused: params.get("paused") === "1" };
  useApp.getState().start(params.get("desk") === "1" ? new DeskDemoSource(options) : new SyntheticSource(options));
  if (params.get("marks") !== "0" && prefill > 120) {
    // A shock to the perpetual a little before the end of the history, as the session would mark it.
    const at = (prefill - 75) * 1e9;
    useMarks.getState().add({ id: "demo-shock", kind: "injection", tsNs: at, labelKey: "action.perp_shock" });
  }
}

void boot();

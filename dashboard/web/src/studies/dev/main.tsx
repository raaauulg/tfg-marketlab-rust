// Test page of the studies and alerts, for screenshots and manual checks: the synthetic market with some
// minutes of history, the strip, two study charts and the alerts panel.
//
//   npx vite --host 127.0.0.1 --port 8503 --strictPort
//   http://127.0.0.1:8503/src/studies/dev/index.html?lang=es&prefill=900&paused=1
//
// Query parameters: lang, seed, narrow=1 (one column, 480 px wide: the charts as in a narrow window), prefill (simulated seconds generated before going live), paused=1, and
// charts=<study>,<study> (the two charts; `vpin,order-trade-ratio` by default), and demo=0 to leave out
// the demonstration rule (live VPIN crossing its session p80, so that alerts fire within minutes).

import { StrictMode, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "../../app/appState";
import { SyntheticSource } from "../../core/sources";
import { useI18n } from "../../i18n";
import { PANELS } from "../../panels";
import { FeedStoreContext } from "../../panels/shared/context";
import { useAlertLog, useAlertRules } from "../../alerts/store";
import "../../ui/base.css";
import { useLive } from "../live";
import "./dev.css";

const params = new URLSearchParams(window.location.search);
const charts = (params.get("charts") ?? "vpin,order-trade-ratio").split(",").slice(0, 2);

function Cell({ id, className }: { id: string; className: string }): ReactElement | null {
  const plugin = PANELS.get(id);
  if (!plugin) return null;
  const Component = plugin.Component;
  return (
    <div className={`ml-studies-dev__cell ${className}`}>
      <Component />
    </div>
  );
}

function Page(): ReactElement {
  const store = useApp((state) => state.store);
  const t = useI18n((state) => state.t);
  if (!store) return <p className="ml-studies-dev__waiting">{t("app.loading")}</p>;
  return (
    <FeedStoreContext.Provider value={store}>
      <div className={params.get("narrow") === "1" ? "ml-studies-dev ml-studies-dev--narrow" : "ml-studies-dev"} data-testid="studies-dev">
        <Cell id="studies-strip" className="ml-studies-dev__strip" />
        {charts.map((study) => (
          <Cell key={study} id={`study-${study}`} className="ml-studies-dev__chart" />
        ))}
        <Cell id="alerts" className="ml-studies-dev__alerts" />
      </div>
    </FeedStoreContext.Provider>
  );
}

/** A rule that fires every few minutes on the synthetic market, so the marks and the history have content. */
function addDemoRule(): void {
  const rules = useAlertRules.getState();
  if (rules.rules.some((rule) => rule.id === "demo-vpin")) return;
  rules.put({
    id: "demo-vpin",
    nameKey: "alert.rule.demo",
    mode: "all",
    conditions: [{ study: "vpin", preset: "live", output: "vpin", abs: false, op: "crossUp", threshold: { kind: "percentile", p: 80 } }],
    sustainS: 0,
    cooldownS: 60,
    severity: "serious",
    actions: { notify: true, mark: true, pause: false },
    enabled: true,
    builtin: false,
    published: false,
  });
}

async function boot(): Promise<void> {
  if (params.get("demo") !== "0") addDemoRule();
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
  useApp.getState().start(
    new SyntheticSource({
      seed: number("seed", 1),
      prefillSeconds: number("prefill", 900),
      startPaused: params.get("paused") === "1",
    }),
  );
}

// Read by the measurements of `e2e`-style scripts: the live studies and the alert log.
(window as unknown as { mlStudies: unknown }).mlStudies = { useLive, useAlertLog };

void boot();

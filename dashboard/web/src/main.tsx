import { followApplication } from "./studies/live";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { useApp } from "./app/appState";
import { choiceFromParams, createSource } from "./app/sources";
import { useMarks } from "./core/marks";
import { useI18n } from "./i18n";
import "./ui/base.css";

/**
 * Query parameters (see also `app/sources.ts` for the choice of the source):
 *   lang=es|en        interface language
 *   layout=…          layout of the market screen (terminal-denso, libro-protagonista, linea-de-tiempo)
 *   source=…          synthetic (seed, q, speed, prefill, paused), recording (rec, t), live (session, server)
 *   marks=demo        adds an injection and an alert mark to the synthetic session (to look at how marks are
 *                     drawn in screenshots; the synthetic market itself has no injections)
 *   bench=…           benchmark mode, see `src/bench/bench.ts`
 */
async function boot(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  document.documentElement.lang = useI18n.getState().lang;

  // The canvases draw text themselves: the typeface has to be loaded before the first paint.
  try {
    await Promise.race([
      Promise.all([document.fonts.load('400 11px "Inter Variable"'), document.fonts.load('600 11px "Inter Variable"')]),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  } catch {
    // The fallback typeface is acceptable.
  }

  const root = document.getElementById("root");
  if (!root) throw new Error("missing #root");
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

  if (params.has("bench")) {
    const { runBench } = await import("./bench/bench");
    await runBench(params);
    return;
  }
  // Studies and alerts follow the session from the start, whether or not a study panel is open.
  followApplication();
  const choice = choiceFromParams(params);
  useApp.getState().start(await createSource(choice));
  if (params.get("marks") === "demo" && choice.kind === "synthetic") addDemoMarks(choice.prefillSeconds);
}

/** Marks for looking at how they are drawn: an injection and an alert shortly before the end of the prefill. */
function addDemoMarks(prefillSeconds: number): void {
  const end = Math.max(30, prefillSeconds) * 1e9;
  const marks = useMarks.getState();
  marks.add({ id: "demo-injection", kind: "injection", tsNs: end - 25e9, labelKey: "action.perp_shock" });
  marks.add({ id: "demo-alert", kind: "alert", tsNs: end - 12e9, endNs: end - 7e9, severity: "warning", labelKey: "severity.warning" });
}

void boot();

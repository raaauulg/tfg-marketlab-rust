import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { useApp } from "./app/appState";
import { SyntheticSource } from "./core/sources";
import { useI18n } from "./i18n";
import "./ui/base.css";

/**
 * Query parameters of the development build:
 *   lang=es|en        interface language
 *   seed=N            seed of the synthetic market (default 1)
 *   q=100|50          quantum in ms
 *   speed=1|5|20      pacing factor
 *   prefill=S         simulated seconds of history generated before going live
 *   paused=1          stay paused after the prefill (a reproducible still for screenshots)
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
  const number = (name: string, fallback: number): number => {
    const value = Number(params.get(name));
    return params.has(name) && Number.isFinite(value) ? value : fallback;
  };
  useApp.getState().start(
    new SyntheticSource({
      seed: number("seed", 1),
      quantumNs: number("q", 100) * 1e6,
      speed: number("speed", 1),
      prefillSeconds: number("prefill", 0),
      startPaused: params.get("paused") === "1",
    }),
  );
}

void boot();

import { useEffect, type ReactElement } from "react";
import { scheduler } from "../core/render/scheduler";
import { useI18n } from "../i18n";
import { FeedStoreContext } from "../panels/shared/context";
import { fixedInstant, INSTANT_STEP_LONG_NS, INSTANT_STEP_SHORT_NS, releaseInstant, stepInstant } from "../panels/shared/instant";
import { revealInstant } from "../panels/rewinder/renderer";
import { useLayoutChoice } from "../workspace/layoutChoice";
import { MARKET_LAYOUT_IDS, MARKET_LAYOUTS } from "../workspace/layouts";
import { Workspace } from "../workspace/Workspace";
import { useApp } from "./appState";
import { AlertToast } from "./AlertToast";
import { Glossary } from "./Glossary";
import { installInstantProbe } from "./instantProbe";
import { installShortcuts, type ShortcutAction } from "./shortcuts";
import { TopBar } from "./TopBar";
import { SCREEN_INFO, useUi, type ScreenId } from "./uiState";
import { LabScreen } from "../screens/lab/LabScreen";
import { ValidationScreen } from "../screens/validation/ValidationScreen";
import { CrossoverScreen } from "../screens/crossover/CrossoverScreen";
import { FilteringScreen } from "../screens/mlfilter/FilteringScreen";
import { CompareScreen } from "../screens/compare/CompareScreen";
import { SessionsScreen } from "../screens/sessions/SessionsScreen";
import { SimulatorGate } from "./NeedsSimulator";
import { Tour, useTourAutoStart } from "./tour/Tour";
import "./app.css";

/** `?labdouble=1`: the Laboratorio runs on its test double, which needs no server (the gate is not asked). */
const labDouble = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("labdouble") === "1";

/** True while a dialog, a popover or a menu is open: Esc is theirs. */
function overlayOpen(): boolean {
  return document.querySelector("[data-radix-popper-content-wrapper], [role='dialog'], [role='menu'], [role='listbox']") !== null;
}

/** Moves the fixed instant by `deltaNs` on the market screen and keeps it in the window of the lanes. */
function moveInstant(deltaNs: number): boolean {
  const store = useApp.getState().store;
  if (!store || useUi.getState().screen !== "mercado") return false;
  const at = stepInstant(store, deltaNs);
  if (at === null) return false;
  revealInstant(store, at);
  return true;
}

function runShortcut(action: ShortcutAction): boolean {
  const app = useApp.getState();
  switch (action) {
    case "instant-back":
      return moveInstant(-INSTANT_STEP_SHORT_NS);
    case "instant-forward":
      return moveInstant(INSTANT_STEP_SHORT_NS);
    case "instant-back-long":
      return moveInstant(-INSTANT_STEP_LONG_NS);
    case "instant-forward-long":
      return moveInstant(INSTANT_STEP_LONG_NS);
    case "instant-release":
      if (fixedInstant() === null || useUi.getState().screen !== "mercado" || overlayOpen()) return false;
      releaseInstant();
      return true;
    case "toggle-pause":
      app.togglePause();
      return true;
    case "step":
      app.step(1);
      return true;
    case "faster":
      app.shiftSpeed(1);
      return true;
    case "slower":
      app.shiftSpeed(-1);
      return true;
    case "help":
      useUi.getState().requestHelp();
      return true;
    case "glossary":
      useUi.getState().requestGlossary();
      return true;
    case "layout-1":
    case "layout-2":
    case "layout-3":
      if (useUi.getState().screen === "mercado") useLayoutChoice.getState().setMarket(MARKET_LAYOUT_IDS[Number(action.slice(-1)) - 1]);
      return true;
  }
}

/** A screen of a later milestone: it says which milestone brings it, and nothing else. */
function MilestonePage({ screen }: { screen: ScreenId }): ReactElement {
  const t = useI18n((state) => state.t);
  const info = SCREEN_INFO[screen];
  return (
    <main className="ml-milestone" data-testid={`screen-${screen}`}>
      <h1 className="ml-milestone__title">{t(info.label)}</h1>
      {info.milestone && (
        <p className="ml-milestone__text">{t("milestone.page", { screen: t(info.label), id: info.milestone.id, name: t(info.milestone.name) })}</p>
      )}
      <button type="button" className="ml-bar-btn" onClick={() => useUi.getState().setScreen("mercado")}>
        {t("milestone.back")}
      </button>
    </main>
  );
}

export function App(): ReactElement {
  const store = useApp((state) => state.store);
  const t = useI18n((state) => state.t);
  const screen = useUi((state) => state.screen);
  const layoutId = useLayoutChoice((state) => state.market);
  const layout = MARKET_LAYOUTS.get(layoutId)!.spec;

  useEffect(() => installShortcuts(window, runShortcut), []);
  useEffect(installInstantProbe, []);
  useTourAutoStart(store !== null);
  // `?perf=1`: the frame scheduler is reachable from outside, for the paint measurement of the layouts.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("perf") === "1") (window as unknown as { __marketlabScheduler?: unknown }).__marketlabScheduler = scheduler;
  }, []);

  return (
    <div className="ml-app">
      <TopBar />
      {screen === "laboratorio" ? (
        <SimulatorGate screen="laboratorio" bypass={labDouble}>
          <LabScreen />
        </SimulatorGate>
      ) : screen === "validacion" ? (
        <ValidationScreen />
      ) : screen === "cruce" ? (
        <CrossoverScreen />
      ) : screen === "filtrado" ? (
        <FilteringScreen />
      ) : screen === "real-simulado" ? (
        <SimulatorGate screen="real-simulado">
          <CompareScreen />
        </SimulatorGate>
      ) : screen === "sesiones" ? (
        <SessionsScreen />
      ) : screen !== "mercado" ? (
        <MilestonePage screen={screen} />
      ) : store ? (
        <FeedStoreContext.Provider value={store}>
          <Workspace layout={layout} />
        </FeedStoreContext.Provider>
      ) : (
        <p className="ml-app__waiting">{t("app.loading")}</p>
      )}
      <Glossary />
      <AlertToast />
      <Tour />
    </div>
  );
}

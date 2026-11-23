import { useEffect, type ReactElement } from "react";
import { useI18n } from "../i18n";
import { FeedStoreContext } from "../panels/shared/context";
import { useLayoutChoice } from "../workspace/layoutChoice";
import { MARKET_LAYOUTS } from "../workspace/layouts";
import { Workspace } from "../workspace/Workspace";
import { useApp } from "./appState";
import { installShortcuts, type ShortcutAction } from "./shortcuts";
import { TopBar } from "./TopBar";
import { useUi } from "./uiState";
import "./app.css";

function runShortcut(action: ShortcutAction): void {
  const app = useApp.getState();
  switch (action) {
    case "toggle-pause":
      app.togglePause();
      return;
    case "step":
      app.step(1);
      return;
    case "faster":
      app.shiftSpeed(1);
      return;
    case "slower":
      app.shiftSpeed(-1);
      return;
    case "help":
      useUi.getState().requestHelp();
      return;
    case "glossary":
      useUi.getState().requestGlossary();
      return;
  }
}

export function App(): ReactElement {
  const store = useApp((state) => state.store);
  const t = useI18n((state) => state.t);
  const layoutId = useLayoutChoice((state) => state.market);
  const layout = MARKET_LAYOUTS.get(layoutId)!.layout;

  useEffect(() => installShortcuts(window, runShortcut), []);

  return (
    <div className="ml-app">
      <TopBar />
      {store ? (
        <FeedStoreContext.Provider value={store}>
          <Workspace layout={layout} />
        </FeedStoreContext.Provider>
      ) : (
        <p className="ml-app__waiting">{t("app.loading")}</p>
      )}
    </div>
  );
}

import type { ReactElement } from "react";
import { useI18n } from "../i18n";
import { FeedStoreContext } from "../panels/shared/context";
import { DEFAULT_LAYOUTS } from "../workspace/layouts";
import { Workspace } from "../workspace/Workspace";
import { useApp } from "./appState";
import { TopBar } from "./TopBar";
import "./app.css";

export function App(): ReactElement {
  const store = useApp((state) => state.store);
  const t = useI18n((state) => state.t);
  return (
    <div className="ml-app">
      <TopBar />
      {store ? (
        <FeedStoreContext.Provider value={store}>
          <Workspace layout={DEFAULT_LAYOUTS.market} />
        </FeedStoreContext.Provider>
      ) : (
        <p className="ml-app__waiting">{t("app.loading")}</p>
      )}
    </div>
  );
}

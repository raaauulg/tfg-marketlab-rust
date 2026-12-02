// The Laboratorio screen: the fixed notice that manual scenarios and injections are stress
// analysis, the warnings of the session, and the workspace of the Laboratorio's panels. On a source that takes no
// controls (the synthetic market, a recording) the panels show what they would do and the notice offers a live
// session of the server.

import { useEffect, useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { createSource, rememberChoice } from "../../app/sources";
import { useI18n, type Translate } from "../../i18n";
import { FeedStoreContext } from "../../panels/shared/context";
import { Button, WarningIcon } from "../../ui";
import { Workspace } from "../../workspace/Workspace";
import { optionalText, useLabSession } from "./hooks";
import { caveatsOf, useLab } from "./labState";
import { LAB_LAYOUT } from "./layout";
import "./lab.css";

/** The warnings of the session in the interface language; an unknown id is named as it comes. */
export function caveatTexts(t: Translate, ids: readonly string[]): string[] {
  return ids.map((id) => optionalText(t, `lab.caveat.${id}`) ?? t("lab.caveat.other", { id }));
}

/**
 * The test double of the Laboratorio is only in development and in a build for the tests (`VITE_LAB_DOUBLE=1`):
 * a production build leaves its module out.
 */
const loadDouble = import.meta.env.DEV || import.meta.env.VITE_LAB_DOUBLE === "1" ? () => import("./double") : null;

/** `?labdouble=1`: the Laboratorio runs on its test double (the e2e tests and the screenshots). */
function wantsDouble(): boolean {
  return loadDouble !== null && typeof window !== "undefined" && new URLSearchParams(window.location.search).get("labdouble") === "1";
}

let doubleStarted = false;
let doubleReady = false;

function NewLiveSession(): ReactElement {
  const { t } = useI18n();
  const [state, setState] = useState<{ phase: "idle" | "creating" } | { phase: "failed"; reason: string }>({ phase: "idle" });
  const create = async (): Promise<void> => {
    setState({ phase: "creating" });
    const api = useLab.getState().api;
    const result = await api.createSession({ probes: true });
    if (!result.ok) {
      setState({ phase: "failed", reason: result.error });
      return;
    }
    const choice = { kind: "live" as const, sessionId: result.data.id };
    rememberChoice(choice);
    useApp.getState().start(await createSource(choice));
    setState({ phase: "idle" });
  };
  return (
    <>
      <Button label={t("lab.readOnly.newSession")} size="bar" disabled={state.phase === "creating"} onClick={() => void create()} testId="lab-new-session">
        {state.phase === "creating" ? t("lab.readOnly.creating") : t("lab.readOnly.newSession")}
      </Button>
      {state.phase === "failed" && (
        <span className="ml-lab-notice__caveat" role="alert">
          {t("lab.readOnly.failed", { reason: state.reason })}
        </span>
      )}
    </>
  );
}

export function LabScreen(): ReactElement {
  const { t } = useI18n();
  const store = useApp((state) => state.store);
  const hello = useApp((state) => state.hello);
  const kind = useApp((state) => state.kind);
  const { interactive } = useLabSession();
  // On the double, the panels wait for its API client, so that nothing asks the page's own server first.
  const [ready, setReady] = useState(!wantsDouble() || doubleReady);
  useEffect(() => {
    if (ready || doubleStarted || !loadDouble) return;
    doubleStarted = true;
    void loadDouble().then((module) => {
      useLab.getState().setApi(module.doubleApi());
      doubleReady = true;
      setReady(true);
      void module.startLabDouble();
    });
  }, [ready]);
  const caveats = caveatTexts(t, caveatsOf(hello));
  return (
    <main className="ml-lab-screen" data-testid="screen-laboratorio">
      <div className="ml-lab-notice" role="note" data-testid="lab-notice">
        <span className="ml-lab-notice__icon">
          <WarningIcon size={12} />
        </span>
        <span className="ml-lab-notice__text">{t("lab.notice.title")}</span>
        {caveats.length > 0 ? (
          <span className="ml-lab-notice__caveat" title={caveats.join(" ")} data-testid="lab-caveats">
            {caveats.join(" ")}
          </span>
        ) : (
          <span className="ml-lab-notice__caveat">{t("lab.notice.text")}</span>
        )}
        {!interactive && hello && (
          <span className="ml-lab-notice__mode" data-testid="lab-read-only">
            {t("lab.readOnly.short", { source: optionalText(t, `source.${kind}`) ?? kind })}
          </span>
        )}
        {!interactive && hello && kind !== "live" && <NewLiveSession />}
      </div>
      <div className="ml-lab-screen__body">
        {store && ready ? (
          <FeedStoreContext.Provider value={store}>
            <Workspace layout={LAB_LAYOUT} />
          </FeedStoreContext.Provider>
        ) : (
          <p className="ml-app__waiting">{t("app.loading")}</p>
        )}
      </div>
    </main>
  );
}

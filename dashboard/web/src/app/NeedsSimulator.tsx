// The screens that build and drive a live simulated market (Laboratorio, Real frente a simulado) are shown only where
// the page has the simulator behind it. On a static site or an offline server they say why they are not there and
// how to start them; the answer is asked for when the screen is opened (`deployment.ts`).

import { useEffect, type ReactElement, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { canSimulate, useDeployment } from "./deployment";
import { SCREEN_INFO, useUi, type ScreenId } from "./uiState";
import "./needs-simulator.css";

export function NeedsSimulatorPage({ screen, mode }: { screen: ScreenId; mode: "static" | "offline" }): ReactElement {
  const t = useI18n((state) => state.t);
  const name = t(SCREEN_INFO[screen].label);
  return (
    <main className="ml-needs-sim" data-testid={`screen-${screen}`} data-needs-simulator={mode}>
      <div className="ml-needs-sim__card">
        <span className="ml-needs-sim__badge">{t(mode === "static" ? "deploy.static.badge" : "deploy.offline.badge")}</span>
        <h1 className="ml-needs-sim__title">{t("deploy.screen.title", { screen: name })}</h1>
        <p className="ml-needs-sim__text">{t(mode === "static" ? "deploy.screen.static" : "deploy.screen.offline", { screen: name })}</p>
        <p className="ml-needs-sim__text">{t("deploy.screen.how")}</p>
        <pre className="ml-needs-sim__command">{t("deploy.screen.command")}</pre>
        <p className="ml-needs-sim__text">{t("deploy.screen.address")}</p>
        <p className="ml-needs-sim__text">{t("deploy.screen.meanwhile")}</p>
        <button type="button" className="ml-btn ml-btn--bar ml-btn--primary" onClick={() => useUi.getState().setScreen("sesiones")} data-testid="needs-sim-sessions">
          {t("deploy.screen.toSessions")}
        </button>
      </div>
    </main>
  );
}

/**
 * Shows `children` where the page can simulate (or where it cannot tell: no server at all leaves the screen as it
 * was, with its own message), and the page above on a static site or an offline server. `bypass` skips the question
 * (the test double of the Laboratorio).
 */
export function SimulatorGate({ screen, bypass, children }: { screen: ScreenId; bypass?: boolean; children: ReactNode }): ReactElement {
  const t = useI18n((state) => state.t);
  const mode = useDeployment((state) => state.mode);
  useEffect(() => {
    if (!bypass) void useDeployment.getState().detect();
  }, [bypass]);
  if (bypass || canSimulate(mode) || mode === "none") return <>{children}</>;
  if (mode === "static" || mode === "offline") return <NeedsSimulatorPage screen={screen} mode={mode} />;
  return (
    <main className="ml-needs-sim" data-testid={`screen-${screen}`}>
      <p className="ml-app__waiting">{t("app.loading")}</p>
    </main>
  );
}

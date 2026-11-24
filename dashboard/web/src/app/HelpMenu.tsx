// «Ayuda» of the top bar: the help of the panel chosen (the same as the key ?) and the guided tour of Mercado.

import { Popover } from "radix-ui";
import { useState, type ReactElement } from "react";
import { useI18n } from "../i18n";
import { PANELS } from "../panels";
import { readTheme } from "../ui";
import { useTour } from "./tour/tourState";
import { useUi } from "./uiState";
import "./tour/tour.css";

export function HelpMenu(): ReactElement {
  const t = useI18n((state) => state.t);
  const activePanel = useUi((state) => state.activePanel);
  const screen = useUi((state) => state.screen);
  const [open, setOpen] = useState(false);
  const plugin = activePanel ? PANELS.get(activePanel) : undefined;
  const panelName = plugin ? t(plugin.title) : null;
  const theme = readTheme();
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button type="button" className="ml-bar-btn" title={t("topbar.helpTitle")} aria-haspopup="menu" data-testid="topbar-help">
          <span className="ml-bar-btn__mark">?</span>
          {t("topbar.help")}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-popover ml-help-menu" side="bottom" align="end" sideOffset={theme.space2} collisionPadding={theme.space4} role="menu" aria-label={t("help.menu.label")} data-testid="help-menu">
          <button
            type="button"
            role="menuitem"
            className="ml-help-menu__item"
            disabled={!panelName || screen !== "mercado"}
            onClick={() => {
              setOpen(false);
              useUi.getState().requestHelp(activePanel ?? undefined);
            }}
            data-testid="help-menu-panel"
          >
            {panelName && screen === "mercado" ? t("help.menu.panel", { panel: panelName }) : t("help.menu.noPanel")}
          </button>
          <button
            type="button"
            role="menuitem"
            className="ml-help-menu__item"
            onClick={() => {
              setOpen(false);
              if (useUi.getState().screen !== "mercado") useUi.getState().setScreen("mercado");
              useTour.getState().start();
            }}
            data-testid="help-menu-tour"
          >
            {t("help.menu.tour")}
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

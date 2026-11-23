import type { FunctionComponent } from "react";
import type { MessageKey } from "../i18n";

/**
 * A panel plugin. Each panel lives in its own directory under `src/panels/` and default-exports one of
 * these from its `index.tsx`; the registry picks it up without any other registration. Where a panel sits by
 * default is not its business: that is a saved layout (`src/workspace/layouts/`).
 */
export interface PanelPlugin {
  /** Unique identifier: the name of the dockable component and the key of its help text. */
  id: string;
  /** Dictionary key of the tab title. */
  title: MessageKey;
  Component: FunctionComponent;
}

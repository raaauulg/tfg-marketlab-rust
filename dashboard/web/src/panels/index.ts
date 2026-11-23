// Panel registry: every `src/panels/<name>/index.tsx` that default-exports a `PanelPlugin` is a panel.

import type { PanelPlugin } from "./types";

const modules = import.meta.glob<{ default: PanelPlugin }>("./*/index.tsx", { eager: true });

export const PANELS: ReadonlyMap<string, PanelPlugin> = new Map(
  Object.values(modules)
    .map((module) => module.default)
    .filter((plugin): plugin is PanelPlugin => plugin !== undefined && typeof plugin.id === "string")
    .map((plugin) => [plugin.id, plugin]),
);

export type { PanelPlugin } from "./types";

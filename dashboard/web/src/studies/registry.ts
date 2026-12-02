// Study registry: every `src/studies/<name>/index.ts` that default-exports a `StudyDefinition` is a study.
// Nothing else has to be registered: the strip, the charts and the alert editor read this map.

import type { StudyDefinition } from "./types";

const modules = import.meta.glob<{ default?: StudyDefinition }>("./*/index.ts", { eager: true });

function isDefinition(value: unknown): value is StudyDefinition {
  const candidate = value as StudyDefinition | undefined;
  return candidate !== undefined && typeof candidate.id === "string" && typeof candidate.create === "function";
}

export const STUDIES: ReadonlyMap<string, StudyDefinition> = new Map(
  Object.values(modules)
    .map((module) => module.default)
    .filter(isDefinition)
    .sort((a, b) => a.order - b.order)
    .map((definition) => [definition.id, definition]),
);

/** Identifier of the panel (and of the help) of a study. */
export function studyPanelId(studyId: string): string {
  return `study-${studyId}`;
}

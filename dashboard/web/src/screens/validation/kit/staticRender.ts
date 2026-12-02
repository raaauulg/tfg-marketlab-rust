// For the tests of the results screens: the published results loaded as the screens load them, the interface set to
// a language, and a screen rendered to its painted text (tags removed, entities decoded, spaces collapsed).

import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formattersFor, translate, useI18n, type Lang } from "../../../i18n";
import { loadResultsData, ResultsContext, type ResultsData } from "./data";

/**
 * The help buttons read the theme tokens from the document; outside a browser there are none, so the tests give them
 * an empty style sheet (every token reads as missing, which the theme reader accepts).
 */
function stubStyles(): void {
  const scope = globalThis as unknown as { document?: unknown; getComputedStyle?: unknown };
  if (scope.document === undefined) scope.document = { documentElement: {}, head: {} };
  if (scope.getComputedStyle === undefined) scope.getComputedStyle = () => ({ getPropertyValue: () => "" });
}

export async function resultsIn(lang: Lang): Promise<ResultsData> {
  stubStyles();
  const state = { lang, t: (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate(lang, key, params), fmt: formattersFor(lang) };
  useI18n.setState(state);
  // A static render reads the store's initial state (its server snapshot), so the language goes there too.
  Object.assign(useI18n.getInitialState(), state);
  return loadResultsData(lang);
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'", "&#39;": "'", "&nbsp;": " " };

/** The text a reader sees, from static markup: no tags, no attributes, entities decoded, spaces collapsed. */
export function paintedText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&[#\w]+;/g, (entity) => ENTITIES[entity] ?? entity)
    .replace(/[ \t\n]+/g, " ")
    .trim();
}

/** Renders a screen of the results with its data and returns the markup. */
export function renderScreen<P extends { data: ResultsData }>(component: ComponentType<P>, props: P): string {
  return renderToStaticMarkup(createElement(ResultsContext.Provider, { value: props.data }, createElement(component, props)));
}

/** Problems a page must not have: text keys that did not resolve, placeholders and cells that are only a dash. */
export function placeholderProblems(html: string): string[] {
  const text = paintedText(html);
  const problems: string[] = [];
  const key = text.match(/\b(?:validation|xover|mlfilter|common|res)\.[a-zA-Z0-9_]+\.[a-zA-Z0-9_.]+/);
  if (key) problems.push(`unresolved key ${key[0]}`);
  if (/\{\w+\}/.test(text)) problems.push("unfilled placeholder");
  if (/\b(?:TBD|TODO|undefined|NaN)\b/.test(text) || /\blorem\b/i.test(text)) problems.push("placeholder word");
  if (/>\s*[—–-]\s*</.test(html)) problems.push("an element that is only a dash");
  return problems;
}

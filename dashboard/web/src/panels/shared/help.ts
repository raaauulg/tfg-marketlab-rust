// Help of the panels. The long texts are content, not interface strings: they live in
// `src/content/panel-help.<lang>.json`, indexed by panel identifier, and are loaded on demand, with the names of
// the glossary terms each help links to (`src/content/glossary.<lang>.json`).

import { useEffect, useState } from "react";
import { loadGlossary, loadPanelHelp, type PanelHelpFile } from "../../content";
import type { Lang } from "../../i18n";
import type { HelpContent } from "../../ui";

/** Loads once per language; a failure is not kept, so the next attempt asks again. */
function cached<T>(load: (lang: Lang) => Promise<T>): (lang: Lang) => Promise<T> {
  const pending = new Map<Lang, Promise<T>>();
  return (lang) => {
    let promise = pending.get(lang);
    if (!promise) {
      const started = load(lang);
      promise = started;
      pending.set(lang, started);
      started.catch(() => {
        if (pending.get(lang) === started) pending.delete(lang);
      });
    }
    return promise;
  };
}

/** The name a term goes by in a text: its name without what it adds in brackets («Toque (L1)» → «Toque»). */
function shortName(name: string): string {
  return name.replace(/\s*\([^)]*\)\s*$/u, "").trim() || name;
}

const helpFile = cached(loadPanelHelp);
const termNames = cached(async (lang: Lang) => new Map((await loadGlossary(lang)).terms.map((term) => [term.id, shortName(term.term)])));

/** How long a failed load waits before it tries again. */
const RETRY_MS = 5000;

export interface PanelHelpState {
  /** What it shows, how to read it, its units and, when there is one, what to keep in mind. */
  help: HelpContent;
  /** The glossary terms the help speaks of, with the name they go by. */
  terms: ReadonlyArray<{ id: string; label: string }>;
  /** The content could not be loaded (it is tried again a few seconds later). */
  failed: boolean;
}

/**
 * The help of a panel in the current language. Until the content has loaded (or if the panel has none) only
 * the title is given; if it cannot be loaded, `failed` says so and it is tried again.
 */
export function usePanelHelp(panelId: string, title: string, lang: Lang): PanelHelpState {
  const [file, setFile] = useState<PanelHelpFile | null>(null);
  const [names, setNames] = useState<Map<string, string> | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    let retry: ReturnType<typeof setTimeout> | null = null;
    helpFile(lang).then(
      (value) => {
        if (!current) return;
        setFile(value);
        setFailed(false);
      },
      () => {
        if (!current) return;
        setFailed(true);
        retry = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS);
      },
    );
    // The names of the terms only add links: without them the help still reads.
    termNames(lang).then(
      (value) => {
        if (current) setNames(value);
      },
      () => undefined,
    );
    return () => {
      current = false;
      if (retry !== null) clearTimeout(retry);
    };
  }, [lang, attempt]);
  const help = file?.language === lang ? file.panels[panelId] : undefined;
  if (!file || !help) return { help: { title, sections: [] }, terms: [], failed: failed && file === null };
  const sections = [
    { heading: file.labels.what, text: help.what },
    { heading: file.labels.how, text: help.how },
    { heading: file.labels.units, text: help.units },
  ];
  if (help.note) sections.push({ heading: file.labels.note, text: help.note });
  const terms = names ? help.terms.flatMap((id) => (names.has(id) ? [{ id, label: names.get(id)! }] : [])) : [];
  return { help: { title, sections }, terms, failed: false };
}

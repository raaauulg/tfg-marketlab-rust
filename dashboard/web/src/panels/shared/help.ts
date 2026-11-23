// Help of the panels. The long texts are content, not interface strings: they live in
// `src/content/panel-help.<lang>.json`, indexed by panel identifier, and are loaded on demand.

import { useEffect, useState } from "react";
import { loadPanelHelp, type PanelHelpFile } from "../../content";
import type { Lang } from "../../i18n";
import type { HelpContent } from "../../ui";

const loaded = new Map<Lang, Promise<PanelHelpFile | null>>();

function load(lang: Lang): Promise<PanelHelpFile | null> {
  let pending = loaded.get(lang);
  if (!pending) {
    pending = loadPanelHelp(lang).catch(() => null);
    loaded.set(lang, pending);
  }
  return pending;
}

/**
 * The help of a panel in the current language: what it shows, how to read it, its units and, when there is
 * one, what to keep in mind. Until the content has loaded (or if the panel has none) only the title is given.
 */
export function usePanelHelp(panelId: string, title: string, lang: Lang): HelpContent {
  const [file, setFile] = useState<PanelHelpFile | null>(null);
  useEffect(() => {
    let current = true;
    void load(lang).then((value) => {
      if (current) setFile(value);
    });
    return () => {
      current = false;
    };
  }, [lang]);
  const help = file?.language === lang ? file.panels[panelId] : undefined;
  if (!file || !help) return { title, sections: [] };
  const sections = [
    { heading: file.labels.what, text: help.what },
    { heading: file.labels.how, text: help.how },
    { heading: file.labels.units, text: help.units },
  ];
  if (help.note) sections.push({ heading: file.labels.note, text: help.note });
  return { title, sections };
}

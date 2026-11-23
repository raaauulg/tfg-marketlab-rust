// The published results the three results screens show: the extracted blocks (validation, crossover, filtering), their
// explanatory texts in the interface language, where each text comes from, and the line of every cited source.
// Everything is loaded on demand, once per language, and shared by the three screens.

import { createContext, useContext, useEffect, useState } from "react";
import { loadResultTextRefs, loadResultTexts, type ResultTextRef, type ResultTexts } from "../../../content";
import { loadMlfilter, loadValidation, loadXover, type MlfilterBlock, type SourceRef, type ValidationBlock, type XoverBlock } from "../../../data/results";
import { useI18n, type Lang } from "../../../i18n";

export interface ResultsData {
  validation: ValidationBlock;
  xover: XoverBlock;
  mlfilter: MlfilterBlock;
  /** Text key → text, in the interface language. */
  texts: ResultTexts;
  /** Text key → the document and section it paraphrases. */
  textRefs: Record<string, ResultTextRef>;
  /** `sourceLineKey(file, heading, table)` → line of that heading or header row in the file. */
  lines: Record<string, number>;
}

/** Key of a source in the line table (the same as `scripts/results/source-lines.mjs`). */
export const sourceLineKey = (file: string, heading: string | null, table: string | null): string => `${file}#${heading ?? ""}#${table ?? ""}`;

async function loadLines(): Promise<Record<string, number>> {
  const module = await import("../../../data/results/source-lines.json");
  return module.default as Record<string, number>;
}

const pending = new Map<Lang, Promise<ResultsData>>();

/** Loads the results once per language; a failure is forgotten so that the next attempt asks again. */
export function loadResultsData(lang: Lang): Promise<ResultsData> {
  let promise = pending.get(lang);
  if (!promise) {
    promise = Promise.all([loadValidation(), loadXover(), loadMlfilter(), loadResultTexts(lang), loadResultTextRefs(), loadLines()]).then(
      ([validation, xover, mlfilter, texts, textRefs, lines]) => ({ validation, xover, mlfilter, texts, textRefs, lines }),
    );
    pending.set(lang, promise);
    const started = promise;
    started.catch(() => {
      if (pending.get(lang) === started) pending.delete(lang);
    });
  }
  return promise;
}

/** The results in the interface language; `null` while they load. */
export function useResultsData(): { data: ResultsData | null; failed: boolean; retry(): void } {
  const lang = useI18n((state) => state.lang);
  const [state, setState] = useState<{ lang: Lang; data: ResultsData | null; failed: boolean }>({ lang, data: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    loadResultsData(lang).then(
      (data) => {
        if (current) setState({ lang, data, failed: false });
      },
      () => {
        if (current) setState({ lang, data: null, failed: true });
      },
    );
    return () => {
      current = false;
    };
  }, [lang, attempt]);
  // Until the new language has loaded, the texts of the previous one are not shown.
  const data = state.lang === lang ? state.data : null;
  return { data, failed: state.lang === lang && state.failed, retry: () => setAttempt((n) => n + 1) };
}

export const ResultsContext = createContext<ResultsData | null>(null);

/** The loaded results; only inside a results screen. */
export function useResults(): ResultsData {
  const data = useContext(ResultsContext);
  if (!data) throw new Error("useResults outside a results screen");
  return data;
}

/** The text of a key of the results content (the key itself, visibly, if it were missing; a test forbids that). */
export function useText(): (key: string) => string {
  const { texts } = useResults();
  return (key) => texts[key] ?? key;
}

/** «docs/MODEL-CARD.md:214 · §3.4 Frequencies…» for a source of a block. */
export function sourceLabel(data: Pick<ResultsData, "lines">, ref: Pick<SourceRef, "file" | "heading" | "table">): string {
  const line = data.lines[sourceLineKey(ref.file, ref.heading, ref.table)];
  const at = line === undefined ? ref.file : `${ref.file}:${line}`;
  return ref.heading ? `${at} · §${ref.heading}` : at;
}

/** Where a text of the results content comes from, for its tooltip. */
export function textSourceLabel(data: Pick<ResultsData, "lines" | "textRefs">, key: string): string | undefined {
  const ref = data.textRefs[key];
  if (!ref?.file) return undefined;
  return sourceLabel(data, { file: ref.file, heading: ref.heading, table: null });
}

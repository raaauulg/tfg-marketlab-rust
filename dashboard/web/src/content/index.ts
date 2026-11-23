// Shapes and loaders of the bilingual content of this directory: the explanatory texts of the result blocks, the
// glossary and the help of every panel. `node --test scripts/results/` checks the files (same keys in both languages,
// no empty text, same figures, references to the published documents).

export type ContentLang = "es" | "en";

export type GlossaryCategory = "model" | "validation" | "phase2" | "studies" | "market";

export interface GlossaryTerm {
  /** Stable identifier, the same in both languages; `see` and the panel help refer to it. */
  id: string;
  term: string;
  definition: string;
  category: GlossaryCategory;
  /** Identifiers of related terms. */
  see: string[];
}

export interface GlossaryFile {
  schema: "marketlab-glossary/1";
  language: ContentLang;
  /** Label of each category, in display order. */
  categories: Record<GlossaryCategory, string>;
  terms: GlossaryTerm[];
}

export interface PanelHelp {
  title: string;
  /** What the panel shows. */
  what: string;
  /** How to read it. */
  how: string;
  units: string;
  /** Known limitations to keep in mind. */
  note?: string;
  /** Identifiers of the glossary terms the help links to. */
  terms: string[];
}

export interface PanelHelpFile {
  schema: "marketlab-panel-help/1";
  language: ContentLang;
  /** Headings of the parts of a help popover. */
  labels: { what: string; how: string; units: string; note: string };
  /** Help by panel identifier. */
  panels: Record<string, PanelHelp>;
}

/** Explanatory texts of the result blocks: text key (`TextKey` of `src/data/results`) to text. */
export type ResultTexts = Record<string, string>;

/** Where a result text comes from: a published document, its section, and figures that are arithmetic on published ones. */
export interface ResultTextRef {
  file: string | null;
  heading: string | null;
  /** Further places that hold some of the figures: a whole file, or one section of a Markdown document. */
  also?: Array<string | { file: string; heading: string }>;
  derived?: number[];
}

/**
 * Where the figures of a glossary definition come from: a published document (`file`), or the line of the
 * configuration or source code of the model that states the figure (`file`, `key` and `quote`).
 */
export interface GlossarySource {
  file: string;
  key?: string;
  quote?: string;
}

/** Sources of one term; `derived` are figures computed from the cited ones, `plan` figures the interface itself defines. */
export interface GlossaryRef {
  sources: GlossarySource[];
  derived?: number[];
  plan?: number[];
}

export async function loadGlossary(lang: ContentLang): Promise<GlossaryFile> {
  const module = lang === "es" ? await import("./glossary.es.json") : await import("./glossary.en.json");
  return module.default as unknown as GlossaryFile;
}

export async function loadPanelHelp(lang: ContentLang): Promise<PanelHelpFile> {
  const module = lang === "es" ? await import("./panel-help.es.json") : await import("./panel-help.en.json");
  return module.default as unknown as PanelHelpFile;
}

export async function loadResultTexts(lang: ContentLang): Promise<ResultTexts> {
  const module = lang === "es" ? await import("./results.es.json") : await import("./results.en.json");
  return module.default as ResultTexts;
}

export async function loadResultTextRefs(): Promise<Record<string, ResultTextRef>> {
  const module = await import("./results.refs.json");
  return module.default as unknown as Record<string, ResultTextRef>;
}

export async function loadGlossaryRefs(): Promise<Record<string, GlossaryRef>> {
  const module = await import("./glossary.refs.json");
  return module.default as unknown as Record<string, GlossaryRef>;
}

// Interface language: typed dictionaries, the current language and the formatters that go with it.

import { create } from "zustand";
import { en } from "./en";
import { es, type MessageKey } from "./es";
import { createFormatters, LANGS, type Formatters, type Lang } from "./format";

export type { MessageKey } from "./es";
export { LANGS, LOCALE, createFormatters, type Formatters, type Lang } from "./format";

export const DICTIONARIES: Record<Lang, Record<MessageKey, string>> = { es, en };

export const DEFAULT_LANG: Lang = "es";

const STORAGE_KEY = "marketlab.lang";

export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** Looks a message up and fills its `{placeholders}`. */
export function translate(lang: Lang, key: MessageKey, params?: Record<string, string | number>): string {
  const template = DICTIONARIES[lang][key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
}

function isLang(value: unknown): value is Lang {
  return typeof value === "string" && (LANGS as readonly string[]).includes(value);
}

/** Language to start with: the `lang` query parameter, then the saved choice, then Spanish. */
export function initialLang(): Lang {
  if (typeof window === "undefined") return DEFAULT_LANG;
  const fromUrl = new URLSearchParams(window.location.search).get("lang");
  if (isLang(fromUrl)) return fromUrl;
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isLang(saved)) return saved;
  } catch {
    // Storage can be unavailable (private mode); the default language is fine then.
  }
  return DEFAULT_LANG;
}

const formatterCache = new Map<Lang, Formatters>();

export function formattersFor(lang: Lang): Formatters {
  let formatters = formatterCache.get(lang);
  if (!formatters) {
    formatters = createFormatters(lang);
    formatterCache.set(lang, formatters);
  }
  return formatters;
}

interface I18nState {
  lang: Lang;
  t: Translate;
  fmt: Formatters;
  setLang(lang: Lang): void;
}

function stateFor(lang: Lang): Pick<I18nState, "lang" | "t" | "fmt"> {
  return { lang, t: (key, params) => translate(lang, key, params), fmt: formattersFor(lang) };
}

export const useI18n = create<I18nState>((set) => ({
  ...stateFor(initialLang()),
  setLang(lang) {
    try {
      window.localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      // See `initialLang`.
    }
    document.documentElement.lang = lang;
    set(stateFor(lang));
  },
}));

// Checks for the bilingual text files: figures written in a text must be the same in Spanish and in English and
// must appear in the document the text cites. Used by the tests.

const LETTER = 'A-Za-zÀ-ÖØ-öø-ÿĀ-žΑ-ωϑϕ';
/** Word that starts with a letter and contains a digit (R3sh2, F0-1, t1_T4_gap, v1.0, p97_5, sign_acf_10_100…). */
const IDENTIFIER = new RegExp(`[${LETTER}_][${LETTER}0-9_]*(?:[-.][${LETTER}0-9_]*[${LETTER}0-9_])*`, 'gu');
/** Digits glued to letters (12Z, 1btc, 1e-5): labels, not quantities. Ordinals and k/M magnitudes are kept. */
const DIGIT_WORD = new RegExp(`(?<![\\d.,])\\d+[${LETTER}_][${LETTER}0-9_-]*`, 'gu');
const GROUP_ES = '[\\u0020\\u00a0\\u2009\\u202f]';
const NUMBER = {
  es: new RegExp(`([\\u2212+-]?)((?:\\d{1,3}(?:${GROUP_ES}\\d{3})+|\\d+)(?:,\\d+)?)`, 'gu'),
  en: /([−+-]?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)/gu,
};

/**
 * Figures written in a text, in the convention of its language.
 *
 * Identifiers that contain digits are ignored. A minus sign counts when it is U+2212 or an ASCII hyphen that does
 * not join two words or two numbers (so "1–3" and "R3-R2" carry no sign).
 *
 * @param {string} text
 * @param {'es'|'en'} locale
 * @returns {number[]}
 */
export function numbersIn(text, locale) {
  let s = ` ${text} `;
  // Ordinals keep their number: "5.º" / "3.ª" in Spanish, "5th" in English.
  s = s.replace(/(\d+)\.[ºª]/gu, '$1 ').replace(/(\d+)(?:st|nd|rd|th)\b/gu, '$1 ');
  // Magnitude suffixes keep their number: "100k", "0.46M".
  s = s.replace(/(\d)([kM])(?![\w])/gu, '$1 $2');
  s = s.replace(DIGIT_WORD, ' ');
  s = s.replace(IDENTIFIER, (word) => (/\d/.test(word) ? ' ' : word));
  const out = [];
  for (const m of s.matchAll(NUMBER[locale])) {
    const before = s[m.index - 1] ?? ' ';
    const digits = locale === 'es' ? m[2].replace(new RegExp(GROUP_ES, 'gu'), '').replace(',', '.') : m[2].replace(/,/g, '');
    let value = Number(digits);
    const signed = m[1] === '−' || (m[1] === '-' && /[\s(\[;:=/«"]/u.test(before));
    if (signed) value = -value;
    out.push(value);
  }
  return out.sort((a, b) => a - b);
}

/** Figures of a source document, as absolute values (signs are typeset in several ways in the sources). */
export function sourceNumbers(text, locale) {
  const plain = text.replace(/\*\*|`|\\\|/g, ' ');
  return new Set(numbersIn(plain, locale).map((n) => String(Math.abs(n))));
}

/** Convention of a published document: the second part is written in Spanish, the rest in English. */
export const localeOfSource = (file) => (file.startsWith('docs/fase2/') ? 'es' : 'en');

/** Company and product names that must not appear in interface texts (the fee-table names of the study are allowed). */
const BANNED = [
  /binance/i, /bitstamp/i, /coinbase/i, /kraken/i, /bybit/i, /\bokx\b/i, /deribit/i, /\baws\b/i, /amazon/i, /google/i, /microsoft/i, /nvidia/i,
  /github/i, /lightgbm/i, /xgboost/i, /hftbacktest/i, /visualhft/i, /pytorch/i, /tensorflow/i, /scikit/i, /sklearn/i, /bloomberg/i, /reuters/i,
];

export function bannedWords(text) {
  return BANNED.filter((re) => re.test(text)).map((re) => String(re));
}

/** Figures that must match across languages even when small counts are spelled out in one of them ("six-hour"). */
export function significantFigures(text, locale) {
  return [...new Set(numbersIn(text, locale).filter((n) => !Number.isInteger(n) || Math.abs(n) > 12))];
}

/** True when two texts carry the same significant figures. */
export function sameSignificantFigures(es, en) {
  const a = significantFigures(es, 'es');
  const b = significantFigures(en, 'en');
  return a.length === b.length && a.every((n) => b.includes(n));
}

/**
 * Problems of a pair of text dictionaries (same keys, no empty text, same figures in both languages, no banned
 * names). `expectedKeys`, when given, must be exactly the keys of both dictionaries.
 * @returns {string[]}
 */
export function checkDictionaries(es, en, expectedKeys = null) {
  const problems = [];
  const esKeys = Object.keys(es);
  const enKeys = Object.keys(en);
  for (const key of esKeys) if (!(key in en)) problems.push(`${key}: missing in English`);
  for (const key of enKeys) if (!(key in es)) problems.push(`${key}: missing in Spanish`);
  if (expectedKeys) {
    const expected = new Set(expectedKeys);
    for (const key of expected) if (!(key in es)) problems.push(`${key}: expected key without text`);
    for (const key of esKeys) if (!expected.has(key)) problems.push(`${key}: text that no block refers to`);
  }
  for (const key of esKeys) {
    if (!(key in en)) continue;
    for (const [lang, text] of [['es', es[key]], ['en', en[key]]]) {
      if (typeof text !== 'string' || text.trim() === '') problems.push(`${key}: empty text in ${lang}`);
      else if (text !== text.trim() || /\s{2,}/.test(text)) problems.push(`${key}: stray whitespace in ${lang}`);
      else for (const word of bannedWords(text)) problems.push(`${key}: banned name ${word} in ${lang}`);
    }
    if (typeof es[key] !== 'string' || typeof en[key] !== 'string') continue;
    const a = numbersIn(es[key], 'es');
    const b = numbersIn(en[key], 'en');
    if (a.length !== b.length || a.some((n, i) => n !== b[i])) problems.push(`${key}: figures differ: es [${a.join(', ')}] en [${b.join(', ')}]`);
  }
  return problems;
}

/**
 * Figures of the Spanish texts that are not written in the documents each text cites.
 *
 * `refs[key]` is { file, heading, also?, derived? }: the cited file, further files that hold some of the figures
 * and figures that are arithmetic on published ones (listed so that they are visible and reviewed).
 *
 * @param {Record<string, string>} es
 * @param {Record<string, {file: string, heading: string|null, also?: string[], derived?: number[]}>} refs
 * @param {(file: string) => string} readSource  Returns the text of a repository file.
 * @returns {string[]}
 */
export function checkFiguresAgainstSources(es, refs, readSource) {
  const problems = [];
  const cache = new Map();
  const numbersOf = (file) => {
    if (!cache.has(file)) cache.set(file, sourceNumbers(readSource(file), localeOfSource(file)));
    return cache.get(file);
  };
  for (const [key, text] of Object.entries(es)) {
    const ref = refs[key];
    if (!ref) {
      problems.push(`${key}: no source reference`);
      continue;
    }
    const files = ref.file === null ? [] : [ref.file, ...(ref.also ?? [])]; // null: interface label, no figures of its own
    const derived = new Set((ref.derived ?? []).map((n) => String(Math.abs(n))));
    const missing = [...new Set(numbersIn(text, 'es').map((n) => String(Math.abs(n))))].filter(
      (n) => !derived.has(n) && !files.some((file) => numbersOf(file).has(n)),
    );
    if (missing.length > 0) problems.push(`${key}: figures not found in ${files.join(', ') || 'any source (the reference names none)'}: ${missing.join(', ')}`);
  }
  for (const key of Object.keys(refs)) if (!(key in es)) problems.push(`${key}: source reference without text`);
  return problems;
}

const squash = (text) => text.replace(/\s+/g, ' ').trim();

/**
 * Problems of the registered sources of the glossary.
 *
 * `refs[id]` is { sources, derived?, plan? }. A document is cited as { file }; a configuration or source file as
 * { file, key, quote }, where `quote` is the text of the file that states the figure at that key. Every figure of a
 * definition must be written in a cited document or in a quote, or be declared as arithmetic on those (`derived`) or
 * as a definition of the interface itself (`plan`).
 *
 * @param {{id: string, term: string, definition: string}[]} terms  Spanish terms.
 * @param {Record<string, {sources: object[], derived?: number[], plan?: number[]}>} refs
 * @param {(file: string) => string} readSource
 * @returns {string[]}
 */
export function checkGlossarySources(terms, refs, readSource) {
  const problems = [];
  const cache = new Map();
  const numbersOf = (file) => {
    if (!cache.has(file)) cache.set(file, sourceNumbers(readSource(file), localeOfSource(file)));
    return cache.get(file);
  };
  for (const term of terms) {
    const ref = refs[term.id];
    if (!ref) {
      problems.push(`${term.id}: no registered source`);
      continue;
    }
    if (!Array.isArray(ref.sources) || Object.keys(ref).some((name) => !['sources', 'derived', 'plan'].includes(name))) {
      problems.push(`${term.id}: a reference is { sources, derived?, plan? }`);
      continue;
    }
    const declared = [...(ref.derived ?? []), ...(ref.plan ?? [])].map((n) => String(Math.abs(n)));
    const found = new Set(declared);
    const documents = [];
    for (const source of ref.sources) {
      const fields = Object.keys(source).join();
      if (source.file.startsWith('docs/')) {
        if (fields === 'file') documents.push(source.file);
        else problems.push(`${term.id}: a document is cited as { file }`);
        continue;
      }
      if (fields !== 'file,key,quote') {
        problems.push(`${term.id}: a configuration or source file is cited as { file, key, quote }`);
        continue;
      }
      const name = source.key.split(/[.\]]/).filter(Boolean).pop();
      if (!squash(readSource(source.file)).includes(squash(source.quote))) problems.push(`${term.id}: ${source.file} does not contain "${source.quote}"`);
      else if (!source.quote.includes(name)) problems.push(`${term.id}: the quote of ${source.file} does not name the key ${source.key}`);
      else for (const n of numbersIn(source.quote, 'en')) found.add(String(Math.abs(n)));
    }
    const figures = [...new Set(numbersIn(`${term.term} ${term.definition}`, 'es').map((n) => String(Math.abs(n))))];
    const missing = figures.filter((n) => !found.has(n) && !documents.some((file) => numbersOf(file).has(n)));
    if (missing.length > 0) problems.push(`${term.id}: figures without a registered source: ${missing.join(', ')}`);
    for (const n of declared) if (!figures.includes(n)) problems.push(`${term.id}: declared figure ${n} is not in the definition`);
  }
  for (const id of Object.keys(refs)) if (!terms.some((term) => term.id === id)) problems.push(`${id}: source registered for an unknown term`);
  return problems;
}

// Number parsing for the two conventions that appear in the published documents.
//
//   'en'  English documents (docs/*.md):          1,302   0.443   -331   [0.428, 0.455]
//   'es'  Spanish documents of the second part:   1 302   0,443   −331   [0,428; 0,455]   4,6 pb
//
// Every function is strict: text that is not a number in the requested convention throws, so a
// table whose cells change shape is reported instead of silently becoming NaN.

const SUPERSCRIPT = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁻': '-', '⁺': '+',
};

/** Spaces used as thousands separators in the Spanish documents (normal, no-break, thin, narrow no-break, figure). */
const GROUP_SPACE = '[\\u0020\\u00a0\\u2009\\u202f\\u2007]';

// A grouped number cannot start with zero: "0,443" is a Spanish decimal, not the English integer 443.
const RE_EN = new RegExp('^-?(?:[1-9]\\d{0,2}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?(?:[eE][-+]?\\d+)?$');
const RE_ES = new RegExp(`^-?(?:[1-9]\\d{0,2}(?:${GROUP_SPACE}\\d{3})+|\\d+)(?:,\\d+)?$`);
const RE_POW10 = /^(.*?)\s*[·×x]?\s*10([⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)$/u;

/** Units that may follow a number. `pb` (Spanish) and `bp` (English) are the same unit. */
const UNIT_SUFFIX = [
  ['pb', 'bp'], ['bp', 'bp'], ['%', 'percent'], ['×', 'times'], ['BTC', 'btc'], ['USDT', 'usdt'], ['ticks', 'ticks'],
  ['ms', 'ms'], ['min', 'min'], ['s', 's'], ['h', 'h'],
];

const QUALIFIER_PREFIX = [
  ['≈', 'approx'], ['~', 'approx'], ['≤', 'le'], ['≥', 'ge'], ['<', 'lt'], ['>', 'gt'],
];

/** Removes Markdown emphasis and code marks and trims. */
export function stripMarks(text) {
  return String(text).replace(/\*\*|`/g, '').replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=$|[\s).,;:])/g, '$1$2').trim();
}

/** U+2212 (and the typographic variants used as a sign) to ASCII minus; a leading plus sign is dropped. */
function normalizeSign(text) {
  return text.replace(/^[−‒﹣－]/u, '-').replace(/^\+/, '');
}

function fail(raw, locale, what = 'number') {
  throw new Error(`not a ${what} in the '${locale}' convention: ${JSON.stringify(raw)}`);
}

/**
 * Parses one number written in the given convention.
 * @param {string} raw
 * @param {'en'|'es'} locale
 * @returns {number}
 */
export function parseNumber(raw, locale) {
  if (locale !== 'en' && locale !== 'es') throw new Error(`unknown number convention: ${locale}`);
  let text = normalizeSign(stripMarks(raw));
  // a·10ⁿ and 10ⁿ (superscript exponent), e.g. "10⁻⁴" or "4,6·10⁸".
  const pow = RE_POW10.exec(text);
  if (pow) {
    const exponent = Number([...pow[2]].map((ch) => SUPERSCRIPT[ch]).join(''));
    const mantissa = pow[1].trim() === '' || pow[1].trim() === '-' ? Number(`${pow[1].trim()}1`) : parseNumber(pow[1], locale);
    return mantissa * 10 ** exponent;
  }
  let canonical;
  if (locale === 'en') {
    if (!RE_EN.test(text)) fail(raw, locale);
    canonical = text.replace(/,/g, '');
  } else {
    if (!RE_ES.test(text)) fail(raw, locale);
    canonical = text.replace(new RegExp(GROUP_SPACE, 'gu'), '').replace(',', '.');
  }
  const value = Number(canonical);
  if (!Number.isFinite(value)) fail(raw, locale);
  return value;
}

/**
 * Parses a number that may carry a qualifier (≈, <, >, ≤, ≥) and a unit suffix (pb/bp, %, ×, BTC, USDT, ticks, ms, s, min, h).
 * @returns {{value: number, unit: string|null, qualifier: string|null}}
 */
export function parseQuantity(raw, locale) {
  let text = stripMarks(raw);
  let qualifier = null;
  for (const [mark, name] of QUALIFIER_PREFIX) {
    if (text.startsWith(mark)) {
      qualifier = name;
      text = text.slice(mark.length).trim();
      break;
    }
  }
  let unit = null;
  for (const [suffix, name] of UNIT_SUFFIX) {
    if (text.endsWith(suffix) && /[\d⁰¹²³⁴⁵⁶⁷⁸⁹]\s*$/u.test(text.slice(0, -suffix.length))) {
      unit = name;
      text = text.slice(0, -suffix.length).trim();
      break;
    }
  }
  return { value: parseNumber(text, locale), unit, qualifier };
}

/**
 * Parses an interval: "[a; b]" in Spanish, "[a, b]" in English (thousands commas are not followed by a space).
 * @returns {[number, number]}
 */
export function parseInterval(raw, locale) {
  const text = stripMarks(raw);
  const m = /^\[(.*)\]$/su.exec(text);
  if (!m) fail(raw, locale, 'interval');
  const parts = locale === 'es' ? m[1].split(';') : m[1].split(/,\s+/);
  if (parts.length !== 2) fail(raw, locale, 'interval');
  const lo = parseNumber(parts[0], locale);
  const hi = parseNumber(parts[1], locale);
  if (lo > hi) throw new Error(`interval with bounds out of order: ${JSON.stringify(raw)}`);
  return [lo, hi];
}

/**
 * Parses "value [lo; hi]" (or just "value") into an estimate with its 95 % interval.
 * @returns {{value: number, ci95: [number, number]|null}}
 */
export function parseEstimate(raw, locale) {
  const text = stripMarks(raw);
  const at = text.indexOf('[');
  if (at < 0) return { value: parseNumber(text, locale), ci95: null };
  return { value: parseNumber(text.slice(0, at), locale), ci95: parseInterval(text.slice(at), locale) };
}

/** Parses "n/m" into a count and its total. */
export function parseFraction(raw) {
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(stripMarks(raw));
  if (!m) throw new Error(`not a fraction n/m: ${JSON.stringify(raw)}`);
  return { count: Number(m[1]), total: Number(m[2]) };
}

/** Parses values separated by " / " (the way several documents pack two or three numbers in one cell). */
export function parseSlashList(raw, locale) {
  return stripMarks(raw).split(/\s+\/\s+/).map((part) => parseNumber(part, locale));
}

/** A machine-written number (CSV and JSON sources). Empty text is null; anything else must be a finite number. */
export function parseMachineNumber(raw) {
  const text = String(raw).trim();
  if (text === '') return null;
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(text)) throw new Error(`not a machine number: ${JSON.stringify(raw)}`);
  return Number(text);
}

/** Rounds like the documents do when comparing a published rounded figure with its source value. */
export function roundTo(value, decimals) {
  const f = 10 ** decimals;
  return Math.round((value + Math.sign(value) * 1e-12) * f) / f;
}

/** True when a published rounded figure is compatible with the exact source value (half a unit of the last decimal). */
export function agrees(published, exact, decimals) {
  return Math.abs(published - exact) <= 0.5 * 10 ** -decimals + 1e-9;
}

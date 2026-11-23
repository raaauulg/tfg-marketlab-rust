// Types and helpers shared by the three result blocks.

import { t } from '../lib/schema.mjs';

export const UNITS = [
  'dimensionless', // correlations, betas, pure ratios
  'fraction', // share between 0 and 1
  'percent',
  'times', // "x times" multiples
  'bp', // basis points
  'bp_clip_window', // net P&L in bp of the clip notional per six-hour window (main metric of the second part)
  'bp_per_trade', // bp per round-trip trade
  'btc',
  'usdt',
  'usd_million',
  'ticks',
  'lots',
  'ms',
  's',
  'min',
  'h',
  'count',
  'rank',
  'places', // rank positions gained or lost
  'windows',
  'z_sd', // standardised error, in between-block standard deviations
  'log10_usdt',
  'ln_usdt',
];

export const FEES = ['retail', 'vip9', 'lp_rebate', 'zero'];
export const ENVS7 = ['R1', 'R2', 'R2lo', 'R2hi', 'R3sh1', 'R3sh2', 'R3'];
export const ENVS5 = ['R1', 'R2', 'R3sh1', 'R3sh2', 'R3'];

export const commonDefs = {
  TextKey: { type: t.str, doc: 'Key of a text in src/content/results.es.json and results.en.json.' },
  UnitId: { type: t.lit(...UNITS), doc: 'Unit of a figure; its label is the text common.unit.<id> of the content files.' },
  FeeId: { type: t.lit(...FEES), doc: 'Fee table of the study (accounting only).' },
  EnvId: { type: t.lit(...ENVS7), doc: 'Evaluation environment of the second part.' },
  Interval: { type: t.tuple(t.num, t.num), doc: 'Lower and upper bound.' },
  SourceRef: {
    doc: 'Where a block comes from: a file of the repository and, for Markdown, the heading and the header row of the table.',
    type: t.obj({
      file: t.str,
      kind: t.lit('csv', 'json', 'markdown-table', 'markdown-text'),
      heading: t.nullable(t.str),
      table: t.nullable(t.str),
      jsonPath: t.nullable(t.str),
      note: t.nullable(t.str),
    }),
  },
  Estimate: {
    doc: 'A point value with its 95 % confidence interval when one is published.',
    type: t.obj({ value: t.num, ci95: t.nullable(t.ref('Interval')) }),
  },
  Count: { doc: 'A count out of a total, as in "79 of 83".', type: t.obj({ count: t.int, total: t.int }) },
  Datum: {
    doc: 'One published figure of a heterogeneous table cell: a value, a range or a count, with unit and qualifier.',
    type: t.obj({
      id: t.str,
      labelKey: t.nullable(t.key),
      value: t.nullable(t.num),
      range: t.nullable(t.ref('Interval')),
      ci95: t.nullable(t.ref('Interval')),
      count: t.nullable(t.ref('Count')),
      qualifier: t.nullable(t.lit('approx', 'lt', 'gt', 'le', 'ge')),
      unit: t.ref('UnitId'),
    }),
  },
};

/** Builds a Datum; unspecified parts are null. */
export function datum(id, unit, parts = {}, labelPrefix = 'common.datum') {
  return {
    id,
    labelKey: labelPrefix === null ? null : `${labelPrefix}.${id}`,
    value: parts.value ?? null,
    range: parts.range ?? null,
    ci95: parts.ci95 ?? null,
    count: parts.count ?? null,
    qualifier: parts.qualifier ?? null,
    unit,
  };
}

/** Text without Markdown emphasis or code marks, for matching prose. */
export const plain = (text) => text.replace(/\*\*|`/g, '');

/** Number written in the English convention inside prose (accepts U+2212 as the sign). */
export const en = (text) => Number(text.replace(/−/g, '-').replace(/,(?=\d{3})/g, ''));

/** Throws with the name of the check when two figures that must agree do not. */
export function mustAgree(what, a, b, tolerance) {
  if (!(Math.abs(a - b) <= tolerance)) {
    throw new Error(`cross-check failed: ${what}: ${a} against ${b} (tolerance ${tolerance})`);
  }
}

/** Throws when a list does not have the expected length (a table or list that grew or shrank). */
export function mustCount(what, list, expected) {
  if (list.length !== expected) {
    throw new Error(`${what}: expected ${expected} items and found ${list.length}; the source changed shape`);
  }
  return list;
}

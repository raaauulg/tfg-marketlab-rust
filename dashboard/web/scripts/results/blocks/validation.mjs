// Block 1: validation of the 1.0 reference model (C99H1), from the published documents and figure data.

import { capture } from '../lib/markdown.mjs';
import { parseEstimate, parseFraction, parseInterval, parseNumber, parseSlashList } from '../lib/numbers.mjs';
import { t } from '../lib/schema.mjs';
import { csvRef, tableRef, textRef } from '../lib/sources.mjs';
import { datum, en, mustCount, plain } from './common.mjs';

const CARD = 'docs/MODEL-CARD.md';
const VALID = 'docs/VALIDATION-v1.0-6H.md';
const CALIB = 'docs/CALIBRATION.md';
const REVIEW = 'docs/CRITERIA-REVIEW.md';
const COMPARE = 'docs/COMPARISON-v1.0-v1.1.md';
const PASS_CSV = 'scripts/figures/data/passthrough.csv';
const Z_CSV = 'scripts/figures/data/validation_z.csv';

const NUM = '[\\u2212+-]?[\\d.]+';
const D = (id, unit, parts) => datum(id, unit, parts, 'validation.datum');

const MONTHS = { Sep: '09', Oct: '10', Nov: '11', September: '09', October: '10', November: '11' };
const isoDay = (day, month, year = '2026') => `${year}-${MONTHS[month]}-${String(day).padStart(2, '0')}`;

/** "21–28 Sep", "21 Sep – 5 Oct" or "16 Oct – 7 Nov" as ISO dates of 2026 (the year of every published segment). */
function parsePeriod(text, file) {
  const m = capture(text, /^(\d+)(?: (\w+))? ?[–-] ?(\d+) (\w+)$/, file, `a period in "${text}"`);
  return { from: isoDay(m[1], m[2] ?? m[4]), to: isoDay(m[3], m[4]) };
}

function buildStatus(sources) {
  const quote = plain(sources.markdown(CARD).leadingQuote());
  const whole = plain(sources.markdown(VALID).text(/^Six-hour validation of MarketLab 1\.0/));
  capture(quote, /did not confirm the domain of validity of section 3 out of sample under its original criteria/, CARD, 'the out-of-sample statement');
  capture(quote, /1\.0 remains the reference model/, CARD, 'the reference-model statement');
  const hold = capture(quote, /the definitive verdict is the sealed holdout of (\d+)[–-](\d+) November (\d{4}), pending/, CARD, 'the holdout statement');
  const oos = capture(
    whole,
    /"OOS" = the new out-of-sample period, (\d+) October [–-] (\d+) November \((\d+) windows, (\d+) UTC days\)/,
    VALID,
    'the definition of the out-of-sample period',
  );
  return {
    source: [textRef(CARD, null, 'leading update note'), textRef(VALID, null, 'bottom line and notation')],
    model: 'C99H1',
    release: '1.0',
    state: 'valid_in_design_evaluation_not_confirmed_out_of_sample_holdout_pending',
    labelKey: 'validation.status.label',
    detailKey: 'validation.status.detail',
    oneSentenceKey: 'validation.status.oneSentence',
    outOfSample: {
      domainConfirmed: false,
      period: { from: isoDay(oos[1], 'October'), to: isoDay(oos[2], 'November') },
      windows: Number(oos[3]),
      days: Number(oos[4]),
    },
    holdout: { state: 'pending', period: { from: isoDay(hold[1], 'November', hold[3]), to: isoDay(hold[2], 'November', hold[3]) } },
  };
}

function buildCriteria(sources) {
  const heading = /^3\.1 Stylised facts/;
  const card = plain(sources.markdown(CARD).text(heading));
  const valid = plain(sources.markdown(VALID).text(/^3\. Results by segment/));
  const claims = sources.markdown(VALID).table({ heading: /^2\. Pre-registered claims/, header: CLAIMS_HEADER });

  const score = capture(
    card,
    /(\d+) of (\d+) criteria within band \(a criterion fails if more than (\d+) of the (\d+) windows are out of band\)/,
    CARD,
    'the criteria count',
  );
  const f01 = capture(
    card,
    new RegExp(`F0-1 \\(queue at the best price: (\\d+)/(\\d+) windows out, (${NUM})[–-](${NUM}) BTC against a ceiling of (${NUM}); real (${NUM})[–-](${NUM}) BTC\\)`),
    CARD,
    'the F0-1 figures',
  );
  const acf = capture(
    card,
    new RegExp(`sign_acf_10_100 \\((\\d+)/(\\d+) out, (${NUM})[–-](${NUM}) against \\[(${NUM}), (${NUM})\\]\\)`),
    CARD,
    'the sign_acf_10_100 figures',
  );
  const spread = capture(card, /spread_1tick_fraction \((\d+)\/(\d+)\)/, CARD, 'the spread_1tick_fraction figures');
  const limit = capture(
    card,
    /acf1_r10s is at the limit: (\d+)\/(\d+) out, exactly the allowance; one more window would give (\d+)\/(\d+)/,
    CARD,
    'the acf1_r10s figures',
  );
  const equiv = capture(card, /with (\d+) seed sets × (\d+) windows × 6 h, (\d+)\/(\d+) with the same set of failing criteria/, CARD, 'the engine equivalence');
  const partial = capture(card, /(\d+) of (\d+) per-window values \(spread_1tick\) and (\d+) of (\d+) tracking checks/, CARD, 'the partial-pass counts');
  const local = capture(card, /one criterion \((\w+)\) is not measurable locally, so the raw local count is (\d+)\/(\d+)/, CARD, 'the local count');

  const oosQueue = capture(
    valid,
    new RegExp(`F0-1 \\(queue at the best price too heavy, (${NUM}) BTC against (${NUM}) real, out in (\\d+) % of OOS windows\\) and sign_acf_10_100 \\(memory of trade signs too short, out in (\\d+) %\\)`),
    VALID,
    'the out-of-sample F0-1 and sign_acf figures',
  );
  capture(valid, /spread_1tick_fraction \(4\/8 out in the card\) passes in every segment/, VALID, 'the out-of-sample spread_1tick statement');
  const a1 = claims.cells.find((row) => row[0].startsWith('A1 '));
  if (!a1) throw new Error(`${VALID}: claim A1 not found`);
  const oosAcf1 = capture(a1[2], new RegExp(`acf1_r10s out in (\\d+)/(\\d+) = (${NUM}) %`), VALID, 'the out-of-sample acf1_r10s figures');

  // The table of the 21 criteria with their bands is not published: a card carries a band, and the values to set
  // against it, only when the model card states them.
  const card4 = (id, status, out, fields) => {
    const card = { id, status, nameKey: `validation.criteria.${id}.name`, noteKey: `validation.criteria.${id}.note`, windowsOut: out, sim: null, band: null, real: null, outOfSample: null, ...fields };
    if (card.band === null && (card.sim !== null || card.real !== null)) throw new Error(`criterion ${id}: values to compare with a band that is not published`);
    return { ...card, bandPublished: card.band !== null };
  };

  return {
    source: [
      textRef(CARD, '3.1 Stylised facts (six-hour windows)'),
      textRef(VALID, '3. Results by segment', 'out-of-sample figures of the named criteria'),
      tableRef(VALID, '2. Pre-registered claims (OOS)', CLAIMS_HEADER, 'acf1_r10s out of sample (claim A1)'),
    ],
    withinBand: Number(score[1]),
    total: Number(score[2]),
    designWindows: Number(score[4]),
    allowedWindowsOut: Number(score[3]),
    inSample: true,
    bandsPublished: false,
    readingKey: 'validation.criteria.reading',
    cards: [
      card4('F0-1', 'fail', { count: Number(f01[1]), total: Number(f01[2]) }, {
        sim: D('sim', 'btc', { range: [en(f01[3]), en(f01[4])] }),
        band: D('band_ceiling', 'btc', { value: en(f01[5]), qualifier: 'le' }),
        real: D('real', 'btc', { range: [en(f01[6]), en(f01[7])] }),
        outOfSample: { sim: en(oosQueue[1]), real: en(oosQueue[2]), fractionOut: Number(oosQueue[3]) / 100, windowsOut: null, passes: false },
      }),
      card4('sign_acf_10_100', 'fail', { count: Number(acf[1]), total: Number(acf[2]) }, {
        sim: D('sim', 'dimensionless', { range: [en(acf[3]), en(acf[4])] }),
        band: D('band', 'dimensionless', { range: [en(acf[5]), en(acf[6])] }),
        outOfSample: { sim: null, real: null, fractionOut: Number(oosQueue[4]) / 100, windowsOut: null, passes: false },
      }),
      card4('spread_1tick_fraction', 'fail', { count: Number(spread[1]), total: Number(spread[2]) }, {
        outOfSample: { sim: null, real: null, fractionOut: null, windowsOut: null, passes: true },
      }),
      card4('acf1_r10s', 'pass_at_limit', { count: Number(limit[1]), total: Number(limit[2]) }, {
        outOfSample: {
          sim: null,
          real: null,
          fractionOut: en(oosAcf1[3]) / 100,
          windowsOut: { count: Number(oosAcf1[1]), total: Number(oosAcf1[2]) },
          passes: false,
        },
      }),
    ],
    oneMoreWindowWouldGive: { count: Number(limit[3]), total: Number(limit[4]) },
    engineEquivalence: {
      seedSets: Number(equiv[1]),
      windows: Number(equiv[2]),
      withinBand: { count: Number(equiv[3]), total: Number(equiv[4]) },
      sameFailingSet: true,
      perWindowValuesFailed: { count: Number(partial[1]), total: Number(partial[2]) },
      trackingChecksFailed: { count: Number(partial[3]), total: Number(partial[4]) },
      localRawCount: { count: Number(local[2]), total: Number(local[3]) },
      notMeasurableLocally: local[1],
      verdictKey: 'validation.criteria.engineEquivalence',
    },
  };
}

function buildPostOnly(sources) {
  const text = plain(sources.markdown(CARD).text(/^3\.2 Validity checks/));
  const limit = capture(text, /validity limit (\d+)\)/, CARD, 'the post-only validity limit');
  const ratio = capture(
    text,
    new RegExp(`Window 21 September 12Z: (${NUM}) on the prototype, all others ≤ (${NUM}); (${NUM}) on the Rust engine`),
    CARD,
    'the post-only ratios',
  );
  const prob = capture(
    text,
    new RegExp(`P\\(ratio > 10\\) ≈ (${NUM}) per block \\(5[–-]95 %: (${NUM})[–-](${NUM})\\), ≈ (${NUM}) for 12Z blocks \\((${NUM})[–-](${NUM})\\)`),
    CARD,
    'the post-only probabilities',
  );
  return {
    source: [textRef(CARD, '3.2 Validity checks')],
    limit: Number(limit[1]),
    window: '2026-09-21T12Z',
    prototype: en(ratio[1]),
    otherWindowsAtMost: en(ratio[2]),
    rustEngine: en(ratio[3]),
    probabilityAboveLimitPerBlock: { value: en(prob[1]), ci95: null, range: [en(prob[2]), en(prob[3])] },
    probabilityAboveLimit12Z: { value: en(prob[4]), ci95: null, range: [en(prob[5]), en(prob[6])] },
    readingKey: 'validation.postOnly.reading',
  };
}

const RVM_HEADER = ['Measure', 'C99H1', 'Real'];

function buildRealVsModel(sources) {
  const doc = sources.markdown(CARD);
  const heading = /^3\.4 Frequencies, costs and impact/;
  const table = doc.table({ heading, header: RVM_HEADER });
  mustCount(`${CARD}: rows of the real-against-model table`, table.cells, 9);
  const notes = plain(doc.text(heading));
  const cell = (start) => {
    const row = table.cells.find((r) => r[0].startsWith(start));
    if (!row) throw new Error(`${CARD}: row "${start}…" not found in the real-against-model table`);
    return { model: row[1], real: row[2] };
  };
  const cap = (text, pattern, what) => capture(text, new RegExp(pattern), CARD, `${what} in the real-against-model table`);
  const row = (id, model, real) => ({ id, labelKey: `validation.realVsModel.${id}.label`, model, real });

  const b1 = cell('Pass-through beta(1 s)');
  const b1m = cap(b1.model, `^≈ (${NUM}) \\(prototype (${NUM}) (\\[[^\\]]+\\]); Rust (${NUM}) (\\[[^\\]]+\\])\\)$`, 'beta(1 s) of the model');
  const b1r = cap(b1.real, `^(${NUM})[–-](${NUM}) \\((${NUM}) pooled over the window days\\)$`, 'beta(1 s) of the real market');

  const b2 = cell('beta(10 s) / beta(60 s)');
  const b2m = cap(b2.model, `^(${NUM}) / (${NUM}) \\(Rust (${NUM}) / (${NUM})\\)$`, 'beta(10 s) and beta(60 s) of the model');
  const b2r = parseSlashList(b2.real, 'en');

  const jump = cell('Time for the mid to cover 50 % / 77 %');
  const jm = cap(jump.model, `^≈ (${NUM}) ms / (${NUM}) ms$`, 'the jump times of the model');
  const jr = cap(jump.real, `^< (${NUM}) ms / ≈ (${NUM}) ms$`, 'the jump times of the real market');

  const impact = cell('Transient impact battery');
  const im = cap(impact.model, '^(\\d+/\\d+) within the real band \\(prototype and Rust\\)$', 'the impact battery');

  const cost = cell('Cost of a market order');
  const cm = cap(cost.model, `^(${NUM})[–-](${NUM}) bp$`, 'the taker cost of the model');
  const cr = cap(cost.real, `^(${NUM})[–-](${NUM}) bp: about (${NUM})[–-](${NUM})× higher \\(derived from the medians\\)$`, 'the taker cost of the real market');
  const buckets = cap(
    notes,
    `The cost ratios per bucket are (${NUM})× \\(\\$500[–-]3k\\), (${NUM})× \\(\\$3[–-]10k\\), (${NUM})× \\(\\$10[–-]30k\\) and (${NUM})× \\(\\$30[–-]100k\\)`,
    'the cost ratios per bucket',
  );

  const book = cell('Book beyond the best price');
  const bm = cap(
    book.model,
    `^empty beyond about (${NUM})[–-](${NUM}) bp: an IOC sweep of \\$1M/\\$5M fills about \\$(${NUM})[–-](${NUM})M$`,
    'the book of the model',
  );
  const br = cap(book.real, `^\\$(${NUM})M within 1 bp, \\$(${NUM})M within 5 bp, \\$(${NUM})M within 100 bp$`, 'the book of the real market');

  const depth = cell('Depth within 5 / 10 bp');
  const dm = cap(depth.model, `^≈ (${NUM})× / ≈ (${NUM})× too thin \\(derived from the out-of-sample z-scores\\)$`, 'the depth ratios');

  const hf = cell('High-frequency battery');
  const hm = cap(hf.model, '^(\\d+/\\d+) within the daily p10[–-]p90 bands$', 'the high-frequency battery');
  const hr = cap(hf.real, '^(\\d+) real days$', 'the days of the high-frequency battery');

  const adv = cell('Adverse selection after a passive fill');
  const am = cap(
    adv.model,
    `^(\\d+/\\d+) within band \\(back of queue \\+1/\\+5/\\+10 s: (${NUM}) / (${NUM}) / (${NUM}) bp; front \\+5 s (${NUM})\\)$`,
    'the adverse selection of the model',
  );
  const ar = cap(adv.real, `^(${NUM}) / (${NUM}) / (${NUM}); (${NUM})$`, 'the adverse selection of the real market');

  return {
    source: [tableRef(CARD, '3.4 Frequencies, costs and impact', RVM_HEADER), textRef(CARD, '3.4 Frequencies, costs and impact', 'notes under the table')],
    tableRows: table.cells.length,
    rows: [
      row('beta_1s', [
        D('headline', 'dimensionless', { value: en(b1m[1]), qualifier: 'approx' }),
        D('prototype', 'dimensionless', { value: en(b1m[2]), ci95: parseInterval(b1m[3], 'en') }),
        D('rust', 'dimensionless', { value: en(b1m[4]), ci95: parseInterval(b1m[5], 'en') }),
      ], [D('range', 'dimensionless', { range: [en(b1r[1]), en(b1r[2])] }), D('pooled', 'dimensionless', { value: en(b1r[3]) })]),
      row('beta_10s', [D('prototype', 'dimensionless', { value: en(b2m[1]) }), D('rust', 'dimensionless', { value: en(b2m[3]) })], [
        D('value', 'dimensionless', { value: b2r[0] }),
      ]),
      row('beta_60s', [D('prototype', 'dimensionless', { value: en(b2m[2]) }), D('rust', 'dimensionless', { value: en(b2m[4]) })], [
        D('value', 'dimensionless', { value: b2r[1] }),
      ]),
      row('jump_cover_50', [D('value', 'ms', { value: en(jm[1]), qualifier: 'approx' })], [D('value', 'ms', { value: en(jr[1]), qualifier: 'lt' })]),
      row('jump_cover_77', [D('value', 'ms', { value: en(jm[2]) })], [D('value', 'ms', { value: en(jr[2]), qualifier: 'approx' })]),
      row('impact_battery', [D('within_band', 'count', { count: parseFraction(im[1]) })], []),
      row('taker_cost', [D('median_range', 'bp', { range: [en(cm[1]), en(cm[2])] })], [
        D('median_range', 'bp', { range: [en(cr[1]), en(cr[2])] }),
        D('ratio', 'times', { range: [en(cr[3]), en(cr[4])], qualifier: 'approx' }),
      ]),
      row('book_beyond_best', [
        D('empty_beyond', 'bp', { range: [en(bm[1]), en(bm[2])], qualifier: 'approx' }),
        D('sweep_fill', 'usd_million', { range: [en(bm[3]), en(bm[4])], qualifier: 'approx' }),
      ], [
        D('within_1bp', 'usd_million', { value: en(br[1]) }),
        D('within_5bp', 'usd_million', { value: en(br[2]) }),
        D('within_100bp', 'usd_million', { value: en(br[3]) }),
      ]),
      row('depth_thinness', [D('at_5bp', 'times', { value: en(dm[1]), qualifier: 'approx' }), D('at_10bp', 'times', { value: en(dm[2]), qualifier: 'approx' })], []),
      row('hf_battery', [D('within_band', 'count', { count: parseFraction(hm[1]) })], [D('real_days', 'count', { value: Number(hr[1]) })]),
      row('adverse_selection', [
        D('within_band', 'count', { count: parseFraction(am[1]) }),
        D('back_1s', 'bp', { value: en(am[2]) }),
        D('back_5s', 'bp', { value: en(am[3]) }),
        D('back_10s', 'bp', { value: en(am[4]) }),
        D('front_5s', 'bp', { value: en(am[5]) }),
      ], [
        D('back_1s', 'bp', { value: en(ar[1]) }),
        D('back_5s', 'bp', { value: en(ar[2]) }),
        D('back_10s', 'bp', { value: en(ar[3]) }),
        D('front_5s', 'bp', { value: en(ar[4]) }),
      ]),
    ],
    takerCostRatioByBucket: [
      { bucketUsd: [500, 3000], ratio: en(buckets[1]) },
      { bucketUsd: [3000, 10000], ratio: en(buckets[2]) },
      { bucketUsd: [10000, 30000], ratio: en(buckets[3]) },
      { bucketUsd: [30000, 100000], ratio: en(buckets[4]) },
    ],
    notesKey: 'validation.realVsModel.notes',
  };
}

function buildPassThrough(sources) {
  const { rows, comments } = sources.csv(PASS_CSV, { horizon_s: 'int', model: 'number', model_lo: 'number?', model_hi: 'number?', real: 'number' });
  mustCount(`${PASS_CSV}: rows`, rows, 3);
  capture(comments.join(' '), /C99H1 on the Rust engine, 8 windows x 6 h, original seeds/, PASS_CSV, 'the description of the model series');
  capture(comments.join(' '), /Source: docs\/MODEL-CARD\.md, section 3\.4\./, PASS_CSV, 'the section of the model card the real series comes from');
  return {
    source: [csvRef(PASS_CSV, 'the real series is the one of docs/MODEL-CARD.md, section 3.4')],
    unit: 'dimensionless',
    modelSeriesKey: 'validation.passThrough.modelSeries',
    realSeriesKey: 'validation.passThrough.realSeries',
    readingKey: 'validation.passThrough.reading',
    rows: rows.map((r) => {
      if ((r.model_lo === null) !== (r.model_hi === null)) throw new Error(`${PASS_CSV}: half an interval at horizon ${r.horizon_s}`);
      return {
        horizonS: r.horizon_s,
        model: { value: r.model, ci95: r.model_lo === null ? null : [r.model_lo, r.model_hi] },
        real: { value: r.real, ci95: null },
      };
    }),
  };
}

function buildStrategyControl(sources) {
  const heading = /^3\.5 Strategy control/;
  const section = sources.markdown(CARD).section(heading);
  const text = plain(sources.markdown(CARD).text(heading));
  const title = capture(section.title, /\((\d+) simple strategies, (\d+) windows\)/, CARD, 'the size of the strategy control');
  const rank = capture(text, /Ranking identical to the real one in (\d+) of (\d+) windows/, CARD, 'the ranking agreement');
  capture(text, /momentum > lead-lag > maker by net USDT; lead-lag > momentum > maker by gross bp/, CARD, 'the ranking orders');
  const earlier = capture(text, /an earlier, worse model \((\d+)\/(\d+) criteria\) also gets the ranking right in (\d+) of (\d+) windows/, CARD, 'the earlier model');
  const lead = capture(
    text,
    new RegExp(`lead-lag ≈ (${NUM})× the real one \\((${NUM}) against (${NUM}) bp; hit rate (${NUM}) against (${NUM})\\)`),
    CARD,
    'the lead-lag figures',
  );
  const mom = capture(text, new RegExp(`momentum ≈ (${NUM})× \\((${NUM}) against (${NUM}) bp, derived\\)`), CARD, 'the momentum figures');
  const maker = capture(
    text,
    new RegExp(`the maker loses less than in reality \\((${NUM}) against (${NUM}) bp\\) with a hit rate of (${NUM}) against (${NUM})`),
    CARD,
    'the maker figures',
  );
  const strat = (id, sim, real, ratio, hit) => ({
    id,
    nameKey: `validation.strategyControl.${id}.name`,
    pnlBp: { sim: en(sim), real: en(real) },
    simOverReal: ratio === null ? null : en(ratio),
    hitRate: hit === null ? null : { sim: en(hit[0]), real: en(hit[1]) },
  });
  return {
    source: [textRef(CARD, section.title)],
    strategies: Number(title[1]),
    windows: Number(title[2]),
    rankingMatchesReal: { count: Number(rank[1]), total: Number(rank[2]) },
    orderByNetUsdt: ['momentum', 'lead_lag', 'maker'],
    orderByGrossBp: ['lead_lag', 'momentum', 'maker'],
    earlierModel: {
      criteriaWithinBand: { count: Number(earlier[1]), total: Number(earlier[2]) },
      rankingMatchesReal: { count: Number(earlier[3]), total: Number(earlier[4]) },
    },
    unit: 'bp',
    rows: [
      strat('lead_lag', lead[2], lead[3], lead[1], [lead[4], lead[5]]),
      strat('momentum', mom[2], mom[3], mom[1], null),
      strat('maker', maker[1], maker[2], null, [maker[3], maker[4]]),
    ],
    readingKey: 'validation.strategyControl.reading',
    caveatKey: 'validation.strategyControl.caveat',
  };
}

const CLAIMS_HEADER = ['Claim of the 1.0 card', 'Judgement', 'Margin'];
const JUDGEMENTS = {
  'not confirmed': 'not_confirmed',
  'not confirmed (marginal)': 'not_confirmed_marginal',
  confirmed: 'confirmed',
  'confirmed for the voting checks that can be evaluated': 'confirmed_partial',
  'confirmed, exactly at the threshold': 'confirmed_at_threshold',
  'not evaluable': 'not_evaluable',
};

function buildClaims(sources) {
  const doc = sources.markdown(VALID);
  const heading = /^2\. Pre-registered claims/;
  const table = doc.table({ heading, header: CLAIMS_HEADER });
  mustCount(`${VALID}: rows of the claims table`, table.cells, 9);
  const text = plain(doc.text(heading));
  const boot = capture(
    text,
    new RegExp(`A4 (${NUM}), A8 (${NUM}); A1 (${NUM}) with the literal rule, (${NUM}) counting spread_median_bps within band`),
    VALID,
    'the bootstrap probabilities of the claims',
  );
  const cap = (id, margin, pattern) => capture(margin, new RegExp(pattern), VALID, `the margin of claim ${id}`);
  const M = (id, unit, parts) => datum(id, unit, parts, 'validation.claims.metric');
  const headline = {
    A1: (m) => {
      const a = cap('A1', m, `acf1_r10s out in (\\d+/\\d+) = (${NUM}) %`);
      const b = cap('A1', m, 'The real market fails it too \\((\\d+) of (\\d+) windows');
      return [M('acf1_r10s_out', 'windows', { count: parseFraction(a[1]) }), M('spread_median_real_out', 'windows', { count: { count: Number(b[1]), total: Number(b[2]) } })];
    },
    A2: (m) => {
      const a = cap('A2', m, 'No voting check fires in any of the (\\d+) windows');
      const b = cap('A2', m, `the card's own prediction exceeds 10 in (${NUM}) % of OOS windows`);
      return [M('windows_checked', 'windows', { value: Number(a[1]) }), M('post_only_predicted_above_limit', 'percent', { value: en(b[1]) })];
    },
    A3: (m) => [M('post_only_loglog_slope', 'dimensionless', { value: en(cap('A3', m, `log-log slope (${NUM})`)[1]) })],
    A4: (m) => {
      const a = cap('A4', m, `is (${NUM})× the design value \\(limit (${NUM})\\)\\. The OOS T \\((${NUM})\\) is close to the official one \\((${NUM})\\)`);
      return [
        M('tracking_ratio', 'times', { value: en(a[1]) }),
        M('tracking_ratio_limit', 'times', { value: en(a[2]), qualifier: 'le' }),
        M('tracking_t_oos', 'bp', { value: en(a[3]) }),
        M('tracking_t_official', 'bp', { value: en(a[4]) }),
      ];
    },
    A5: (m) => {
      const a = cap('A5', m, `beta\\(1 s\\) = (${NUM}) against (${NUM}) real`);
      return [M('beta_1s_sim', 'dimensionless', { value: en(a[1]) }), M('beta_1s_real', 'dimensionless', { value: en(a[2]) })];
    },
    A6: (m) => {
      const a = cap('A6', m, `(${NUM})× too thin at 5 bp and (${NUM})× at 10 bp`);
      return [M('depth_thin_5bp', 'times', { value: en(a[1]) }), M('depth_thin_10bp', 'times', { value: en(a[2]) })];
    },
    A7: (m) => {
      const a = cap('A7', m, '(\\d+/\\d+) windows ≥ (\\d+) ticks \\(minimum (\\d+)\\)');
      return [
        M('windows_cohesive', 'windows', { count: parseFraction(a[1]) }),
        M('f0_2_floor', 'ticks', { value: Number(a[2]), qualifier: 'ge' }),
        M('f0_2_minimum', 'ticks', { value: Number(a[3]) }),
      ];
    },
    A8: (m) => {
      const a = cap('A8', m, `(\\d+/\\d+) = (${NUM}) ≥ (${NUM}) with \\|mid . V\\| ≤ (${NUM}) bp; none above (${NUM}) bp \\(maximum (${NUM}) bp\\)`);
      const b = cap('A8', m, `it was (\\d+/\\d+) = (${NUM}) and would not have held`);
      return [
        M('windows_within', 'windows', { count: parseFraction(a[1]) }),
        M('fraction_within', 'fraction', { value: en(a[2]) }),
        M('fraction_required', 'fraction', { value: en(a[3]), qualifier: 'ge' }),
        M('mid_v_threshold', 'bp', { value: en(a[4]), qualifier: 'le' }),
        M('mid_v_hard_limit', 'bp', { value: en(a[5]) }),
        M('mid_v_maximum', 'bp', { value: en(a[6]) }),
        M('windows_within_without_7nov', 'windows', { count: parseFraction(b[1]) }),
        M('fraction_within_without_7nov', 'fraction', { value: en(b[2]) }),
      ];
    },
  };
  const rows = table.cells.map((cells) => {
    const id = cells[0].startsWith('Domain') ? 'domain' : capture(cells[0], /^(A\d) /, VALID, `a claim id in "${cells[0]}"`)[1];
    const judgement = JUDGEMENTS[cells[1]];
    if (!judgement) throw new Error(`${VALID}: unknown judgement "${cells[1]}" for claim ${id}`);
    return {
      id,
      inDomainRule: /^(A1|A2|A4|A8|domain)$/.test(id),
      judgement,
      claimKey: `validation.claims.${id}.claim`,
      marginKey: `validation.claims.${id}.margin`,
      headline: id === 'domain' ? [] : headline[id](cells[2]),
    };
  });
  const ids = rows.map((r) => r.id).join(',');
  if (ids !== 'A1,A2,A3,A4,A5,A6,A7,A8,domain') throw new Error(`${VALID}: unexpected claims: ${ids}`);
  return {
    source: [tableRef(VALID, '2. Pre-registered claims (OOS)', CLAIMS_HEADER)],
    segment: 'oos',
    criteria: 'v1',
    preRegistered: true,
    rows,
    judgementLabelKeys: Object.fromEntries([...new Set(Object.values(JUDGEMENTS))].map((j) => [j, `common.judgement.${j}`])),
    bootstrapProbability: { A4: en(boot[1]), A8: en(boot[2]), A1: en(boot[3]), A1CountingSpreadMedianWithinBand: en(boot[4]) },
    bootstrapNoteKey: 'validation.claims.bootstrapNote',
  };
}

const SEG1_HEADER = ['Segment', 'windows (days)', 'x_dev sim / real', 'real − sim', 'segment x_dev (of 20)', 'failing criteria (> 25 %)'];
const SEG2_HEADER = [
  'Segment',
  'beta 1 s sim / real',
  'beta 10 s sim / real',
  'beta 60 s sim / real',
  'depth real/sim at 1 / 5 / 10 bp',
  '|mid − V| sim: median / max (bp)',
  '≤ 1.2 bp',
];
const SEGMENT_IDS = [
  ['design', 'design'],
  ['calibration', 'calibration'],
  ['validation used', 'validation_used'],
  ['OOS', 'oos'],
  ['all', 'all'],
];

function segmentOf(cell, file) {
  const found = SEGMENT_IDS.find(([prefix]) => cell === prefix || cell.startsWith(`${prefix} `));
  if (!found) throw new Error(`${file}: unknown segment "${cell}"`);
  const rest = cell.slice(found[0].length).trim();
  return { id: found[1], period: rest === '' ? null : parsePeriod(rest, file) };
}

function buildSegments(sources) {
  const doc = sources.markdown(VALID);
  const heading = /^3\. Results by segment/;
  const t1 = doc.table({ heading, header: SEG1_HEADER });
  const t2 = doc.table({ heading, header: SEG2_HEADER });
  mustCount(`${VALID}: rows of the x_dev table`, t1.cells, 5);
  mustCount(`${VALID}: rows of the beta, depth and tracking table`, t2.cells, 3);
  const text = plain(doc.text(heading));

  const xdev = t1.cells.map((cells) => {
    const seg = segmentOf(cells[0], VALID);
    const wd = capture(cells[1], /^(\d+) \((\d+)\)$/, VALID, `windows and days of segment ${seg.id}`);
    const [sim, real] = parseSlashList(cells[2], 'en');
    return {
      segment: seg.id,
      period: seg.period,
      windows: Number(wd[1]),
      days: Number(wd[2]),
      xDevSim: sim,
      xDevReal: real,
      realMinusSim: parseNumber(cells[3], 'en'),
      segmentXDev: Number(cells[4]),
      failingCriteria: cells[5].split(/,\s*/),
    };
  });
  const detail = t2.cells.map((cells) => {
    const seg = segmentOf(cells[0], VALID);
    const pair = (cell) => {
      const [sim, real] = parseSlashList(cell, 'en');
      return { sim, real };
    };
    const [d1, d5, d10] = parseSlashList(cells[4], 'en');
    const [median, max] = parseSlashList(cells[5], 'en');
    return {
      segment: seg.id,
      beta1s: pair(cells[1]),
      beta10s: pair(cells[2]),
      beta60s: pair(cells[3]),
      depthRealOverSim: { at1bp: d1, at5bp: d5, at10bp: d10 },
      midVSimBp: { median, max },
      windowsWithinThreshold: parseFraction(cells[6]),
    };
  });

  const drop = capture(
    text,
    new RegExp(`drop in x_dev from design to OOS \\((${NUM}) per window\\) is shared by the real market \\((${NUM})\\)`),
    VALID,
    'the x_dev drop',
  );
  const track = capture(
    text,
    new RegExp(`corr_r10 (${NUM}) → (${NUM}), whole-window \\|mid . V\\| (${NUM}) → (${NUM}), 600[–-]1800 s (${NUM}) → (${NUM}) \\(design → OOS\\)`),
    VALID,
    'the tracking figures',
  );
  const bias = capture(
    text,
    new RegExp(`simulated \\|mid . V\\| stays at (${NUM})[–-](${NUM}) bp while the real one improved \\((${NUM}) → (${NUM}) bp\\): in (\\d+) of (\\d+) OOS windows the simulation is above the real market`),
    VALID,
    'the tracking bias',
  );
  const worst = capture(text, new RegExp(`no window above (${NUM}) bp in all (\\d+)`), VALID, 'the largest |mid − V|');
  const above = capture(text, /The four OOS windows above 1\.2 bp are all active weekdays \(([^)]+) bp\)/, VALID, 'the windows above the threshold');
  const seed = capture(
    text,
    new RegExp(`official window 21 Sep 12Z: (${NUM}) bp with the campaign seed, (${NUM}) bp with the original seed`),
    VALID,
    'the seed sensitivity',
  );
  const windowsAbove = above[1].split(/,\s*/).map((item) => {
    const m = capture(item, new RegExp(`^(\\d+) (\\w+) (\\d\\d)Z (${NUM})$`), VALID, `a window in "${item}"`);
    return { window: `${isoDay(m[1], m[2])}T${m[3]}Z`, midVBp: en(m[4]) };
  });
  mustCount(`${VALID}: out-of-sample windows above the threshold`, windowsAbove, 4);

  return {
    source: [tableRef(VALID, '3. Results by segment', SEG1_HEADER), tableRef(VALID, '3. Results by segment', SEG2_HEADER), textRef(VALID, '3. Results by segment')],
    measurableCriteria: 20,
    thresholdBp: 1.2,
    xDev: xdev,
    detail,
    xDevDropDesignToOos: { sim: en(drop[1]), real: en(drop[2]) },
    tracking: [
      { id: 'corr_r10', unit: 'dimensionless', design: en(track[1]), oos: en(track[2]) },
      { id: 'mid_v_whole_window', unit: 'bp', design: en(track[3]), oos: en(track[4]) },
      { id: 'mid_v_600_1800s', unit: 'bp', design: en(track[5]), oos: en(track[6]) },
    ],
    midVLevelBp: {
      simRange: [en(bias[1]), en(bias[2])],
      realDesign: en(bias[3]),
      realOos: en(bias[4]),
      oosWindowsSimAboveReal: { count: Number(bias[5]), total: Number(bias[6]) },
    },
    largestMidVBp: { value: en(worst[1]), windows: Number(worst[2]) },
    oosWindowsAboveThreshold: windowsAbove,
    seedSensitivity: { window: '2026-09-21T12Z', campaignSeedBp: en(seed[1]), originalSeedBp: en(seed[2]) },
    readingKey: 'validation.segments.reading',
    trackingKey: 'validation.segments.tracking',
    stabilityKey: 'validation.segments.stability',
  };
}

const MOMENT_COLUMNS = { moment: 'string', c99h1: 'number', theta_hat: 'number' };

function buildMoments(sources) {
  const { rows, comments } = sources.csv(Z_CSV, MOMENT_COLUMNS);
  mustCount(`${Z_CSV}: moments`, rows, 17);
  const head = capture(comments.join(' '), /per moment on the (\d+) validation blocks \(6-15 Oct 2026\)/, Z_CSV, 'the number of validation blocks');
  return {
    source: [csvRef(Z_CSV), textRef(CALIB, '8. Validation', 'cited by the file as its origin')],
    unit: 'z_sd',
    blocks: Number(head[1]),
    period: { from: '2026-10-06', to: '2026-10-15' },
    definitionKey: 'validation.moments.definition',
    readingKey: 'validation.moments.reading',
    rows: rows.map((r) => ({ moment: r.moment, c99h1: r.c99h1, thetaHat: r.theta_hat })),
  };
}

const LONG_HEADER = ['Run', 'Period', 'Seeds', 'Six-hour blocks with mean |mid − V| > 1.2 bp', 'Max mean |mid − V| (bp)'];

function buildHorizon(sources) {
  const table = sources.markdown(CALIB).table({ heading: /^10\. Long runs/, header: LONG_HEADER });
  mustCount(`${CALIB}: long runs`, table.cells, 5);
  const text = plain(sources.markdown(CARD).text(/^3\.3 Time horizon/));
  let last = null;
  const rows = table.cells.map((cells) => {
    const run = capture(cells[0], /^(L\d) (C99H1|θ̂)$/, CALIB, `a long run in "${cells[0]}"`);
    if (cells[1] !== 'same') {
      const p = capture(cells[1], /^(\d+) (\w+) (\d\d)Z, (\d+) h/, CALIB, `the period of run ${cells[0]}`);
      last = { start: `${isoDay(p[1], p[2])}T${p[3]}Z`, hours: Number(p[4]) };
    }
    if (!last) throw new Error(`${CALIB}: run ${cells[0]} refers to a previous period that does not exist`);
    return {
      run: run[1],
      model: run[2] === 'C99H1' ? 'c99h1' : 'theta_hat',
      start: last.start,
      hours: last.hours,
      seeds: Number(cells[2]),
      blocksDecoupled: parseFraction(cells[3]),
      maxMeanMidVBp: parseNumber(cells[4], 'en'),
    };
  });
  const l3 = capture(
    text,
    /L3 \(2 October 00Z, 336 h, 1 seed\): (\d+) of (\d+) blocks decoupled, one episode of up to (\d+) bp sustained over a weekend, and a final drift without recovery of (\d+), (\d+) and (\d+) bp/,
    CARD,
    'the L3 figures',
  );
  capture(text, /L1 \(14 October 00Z, a weekday, 24 continuous hours, 3 seeds\): mean \|mid . V\| ≤ 0\.7 bp in 12 of 12/, CARD, 'the L1 figures');
  capture(text, /L2 \(10 October 00Z, 96 h, 2 seeds\): 10 of 32 blocks with mean \|mid . V\| > 1\.2 bp, up to 70\.5 bp/, CARD, 'the L2 figures');
  return {
    source: [tableRef(CALIB, '10. Long runs', LONG_HEADER), textRef(CARD, '3.3 Time horizon')],
    thresholdBp: 1.2,
    rows,
    l3: { sustainedEpisodeBp: Number(l3[3]), finalDriftBp: [Number(l3[4]), Number(l3[5]), Number(l3[6])] },
    readings: [
      { run: 'L1', verdict: 'stable', textKey: 'validation.horizon.L1' },
      { run: 'L2', verdict: 'decouples', textKey: 'validation.horizon.L2' },
      { run: 'L3', verdict: 'decouples', textKey: 'validation.horizon.L3' },
    ],
    readingKey: 'validation.horizon.reading',
  };
}

const COMPARE_HEADER = ['Aspect', 'C99H1', 'θ̂ (not released)', 'Reading'];
const WINDOWS_HEADER = ['Measure', 'Real / band', 'C99H1', 'θ̂'];
const PARAMS_HEADER = ['Parameter', 'C99H1', 'θ̂', '95 % interval'];

function readingOf(text, file) {
  if (/^(better|slightly better|the improvement holds)/.test(text)) return 'better';
  if (/^worse/.test(text)) return 'worse';
  if (/^(unchanged|same|both comply|both decouple over days)$/.test(text)) return 'same';
  if (/^1 bp solved; /.test(text)) return 'mixed';
  throw new Error(`${file}: unrecognised reading "${text}" in the comparison with the calibration candidate`);
}

function buildThetaHat(sources) {
  const doc = sources.markdown(CALIB);
  const table = doc.table({ heading: /^11\. Comparison with C99H1/, header: COMPARE_HEADER });
  mustCount(`${CALIB}: rows of the comparison table`, table.cells, 14);
  const windows = doc.table({ heading: /^8\. Validation/, header: WINDOWS_HEADER });
  mustCount(`${CALIB}: rows of the reference-window table`, windows.cells, 11);
  const params = doc.table({ heading: /^7\. Results with uncertainty/, header: PARAMS_HEADER });
  mustCount(`${CALIB}: parameters of the calibration candidate`, params.cells, 10);

  const P = (id, unit, parts) => datum(id, unit, parts, 'validation.datum');
  const num = (cell) => [P('value', 'dimensionless', { value: parseNumber(cell, 'en') })];
  const z = (cell) => [P('value', 'z_sd', { value: parseNumber(cell, 'en') })];
  const frac = (cell) => [P('within_band', 'count', { count: parseFraction(cell) })];
  const est = (cell) => {
    const e = parseEstimate(cell, 'en');
    return [P('value', 'dimensionless', { value: e.value, ci95: e.ci95 })];
  };
  const depthZ = (cell) => {
    const [a, b, c] = parseSlashList(cell, 'en');
    return [P('at_1bp', 'z_sd', { value: a }), P('at_5bp', 'z_sd', { value: b }), P('at_10bp', 'z_sd', { value: c })];
  };
  const gains = (cell) => {
    const m = capture(cell, new RegExp(`^(${NUM}) / (${NUM}); (${NUM})$`), CALIB, `the quoter gains in "${cell}"`);
    return [
      P('gain_1s', 'dimensionless', { value: en(m[1]) }),
      P('gain_60s', 'dimensionless', { value: en(m[2]) }),
      P('mm_taker_volume', 'btc', { value: en(m[3]) }),
    ];
  };
  const longRuns = (cell) =>
    cell.split(/,\s*/).map((piece) => {
      const m = capture(piece, /^(L\d) (\d+\/\d+)$/, CALIB, `a long run in "${piece}"`);
      return P(m[1], 'count', { count: parseFraction(m[2]) });
    });
  const spec = [
    ['j_calibration', /^J, calibration \(42 blocks\)$/, num, num],
    ['j_validation', /^J, validation \(37 blocks\)$/, num, (cell) => {
      const m = capture(cell, new RegExp(`^(${NUM}) \\(Δ (${NUM}) (\\[[^\\]]+\\])\\)$`), CALIB, `the validation J in "${cell}"`);
      return [P('value', 'dimensionless', { value: en(m[1]) }), P('delta', 'dimensionless', { value: en(m[2]), ci95: parseInterval(m[3], 'en') })];
    }],
    ['beta_1s_pooled', /^beta\(1 s\) pooled, six-hour windows$/, est, est],
    ['beta_1s_z', /^beta_1s per block \(validation z̄\)$/, z, z],
    ['depth_z', /^Depth 1\/5\/10 bp \(validation z̄\)$/, depthZ, depthZ],
    ['f0_1_z', /^F0-1 \(validation z̄\)$/, z, z],
    ['sign_acf_10_100_z', /^sign_acf_10_100 \(validation z̄\)$/, z, z],
    ['f0_2_z', /^F0-2 \(validation z̄; constraint ≥ 100\)$/, z, (cell) => {
      const m = capture(cell, new RegExp(`^(${NUM}); < 100 in (\\d+) blocks$`), CALIB, `F0-2 in "${cell}"`);
      return [P('value', 'z_sd', { value: en(m[1]) }), P('blocks_below_floor', 'count', { value: Number(m[2]) })];
    }],
    ['criteria_within_band', /^Stylised-fact criteria within band, 8 windows$/, frac, frac],
    ['post_only_max', /^Post-only ratio, max over 6 h \(limit 10\)$/, num, num],
    ['impact_points', /^Impact points within band \(of 7\)$/, frac, frac],
    ['quoter_gain', /^Quoter gain 1 s \/ 60 s; market-maker taker volume$/, gains, gains],
    ['tracking_t', /^Tracking T\(\|mid − V\| 600[–-]1800 s\)$/, (c) => [P('value', 'bp', { value: parseNumber(c, 'en') })], (c) => [P('value', 'bp', { value: parseNumber(c, 'en') })]],
    ['long_runs', /^Long runs: six-hour blocks with \|mid − V\| > 1\.2 bp$/, longRuns, longRuns],
  ];
  const rows = table.cells.map((cells, i) => {
    const [id, aspect, left, right] = spec[i];
    if (!aspect.test(cells[0])) throw new Error(`${CALIB}: row ${i + 1} of the comparison table is "${cells[0]}", expected ${aspect}`);
    return {
      id,
      labelKey: `validation.thetaHat.${id}.label`,
      c99h1: left(cells[1]),
      thetaHat: right(cells[2]),
      reading: readingOf(cells[3], CALIB),
    };
  });

  const first = windows.cells[0];
  if (!/^Stylised-fact criteria within band \(of 21\)$/.test(first[0])) throw new Error(`${CALIB}: first row of the reference-window table changed: "${first[0]}"`);
  const fails = capture(first[3], /^(\d+) \(new failures: F0-2 (\d+\/\d+), fills_per_event (\d+\/\d+), notional_median (\d+\/\d+)\)$/, CALIB, 'the new failures of the candidate');

  const parameters = params.cells.map((cells) => {
    const name = capture(cells[0], /^(\w+)(?: \(([^)]*)\))?$/, CALIB, `a parameter name in "${cells[0]}"`);
    const theta = capture(cells[2], new RegExp(`^(${NUM}|[\\d,]+)( †)?(?: \\(cap (${NUM})\\))?$`), CALIB, `the candidate value of ${name[1]}`);
    return {
      parameter: name[1],
      qualifier: name[2] ?? null,
      c99h1: cells[1] === '—' ? null : parseNumber(cells[1], 'en'),
      thetaHat: parseNumber(theta[1], 'en'),
      onRangeBoundary: theta[2] !== undefined,
      boundary: theta[2] === undefined ? null : theta[3] === undefined ? 'range_limit' : 'endogeneity_cap',
      interval95: parseInterval(cells[3], 'en'),
    };
  });
  // The caveat counts the parameters marked in the table: four range limits and the cap of gain_fast.
  const s7 = plain(doc.text(/^7\. Results with uncertainty/));
  const marked = capture(s7, /θ̂ is not the minimiser, and (\d+) parameters sit on or next to a boundary, marked † in the table/u, CALIB, 'the number of parameters on a boundary');
  const onBoundary = parameters.filter((x) => x.onRangeBoundary);
  const atCap = onBoundary.filter((x) => x.boundary === 'endogeneity_cap');
  if (Number(marked[1]) !== onBoundary.length || atCap.length !== 1 || atCap[0].parameter !== 'gain_fast') {
    throw new Error(`cross-check failed: ${CALIB} says ${marked[1]} parameters sit on or next to a boundary, the table marks ${onBoundary.length} (${atCap.map((x) => x.parameter).join(', ')} at a cap)`);
  }

  return {
    source: [
      tableRef(CALIB, '11. Comparison with C99H1', COMPARE_HEADER),
      tableRef(CALIB, '8. Validation', WINDOWS_HEADER, 'criteria count and new failures of the candidate'),
      tableRef(CALIB, '7. Results with uncertainty', PARAMS_HEADER),
    ],
    released: false,
    criteriaWithinBand: { c99h1: parseFraction(table.cells[8][1]), thetaHat: parseFraction(table.cells[8][2]) },
    thetaHatNewFailures: [
      { criterion: 'F0-2', windowsOut: parseFraction(fails[2]) },
      { criterion: 'fills_per_event_mean', windowsOut: parseFraction(fails[3]) },
      { criterion: 'notional_median_usdt', windowsOut: parseFraction(fails[4]) },
    ],
    rows,
    readingLabelKeys: { better: 'common.reading.better', worse: 'common.reading.worse', same: 'common.reading.same', mixed: 'common.reading.mixed' },
    parameters,
    parametersOnBoundary: { count: onBoundary.length, rangeLimits: onBoundary.length - atCap.length, endogeneityCap: atCap.map((x) => x.parameter) },
    parametersNoteKey: 'validation.thetaHat.parametersNote',
    readingKey: 'validation.thetaHat.reading',
  };
}

const V2_HEADER = ['OOS 16 Oct – 7 Nov', '1.0, criteria v1', '1.0, criteria v2', '1.1, criteria v1', '1.1, criteria v2'];

function buildCriteriaV2(sources) {
  const doc = sources.markdown(REVIEW);
  const quote = plain(doc.leadingQuote());
  capture(quote, /The re-reading in section 3 is POST HOC/, REVIEW, 'the post-hoc warning');
  capture(quote, /It is not a validation\./, REVIEW, 'the not-a-validation warning');

  const audit = plain(doc.text(/^1\. Audit/));
  const total = capture(audit, /Each of (\d+) elements was classified/, REVIEW, 'the number of audited elements');
  const classes = capture(
    audit,
    /\(a\) sound: (\d+)\. \(b\) defective by construction: (\d+) \(([^;]+); the last three marginally\)\. \(c\) genuine model failures: (\d+) \(([^)]+)\)\. ([\w]+) and (\w+) are both \(b\) and \(c\)/,
    REVIEW,
    'the audit classification',
  );
  const realMax = capture(audit, new RegExp(`maximum (${NUM}) bp in (\\d+) windows`), REVIEW, 'the largest real |mid − V|');

  const rules = doc.list(/^2\. Criteria v2/);
  mustCount(`${REVIEW}: rules of the criteria v2`, rules, 7);
  const ruleIds = ['K1', 'K2', 'K3', 'K4', 'A4v2', 'unchanged', 'domain_v2'];
  const ruleStarts = [/^\*\*K1\*\*/, /^\*\*K2\*\*/, /^\*\*K3\*\*/, /^\*\*K4\*\*/, /^\*\*A4v2\*\*/, /^\*\*A2, A3, A5[–-]A8 unchanged\*\*/, /^\*\*Domain v2\*\*/];
  rules.forEach((rule, i) => {
    if (!ruleStarts[i].test(rule.text)) throw new Error(`${REVIEW}: rule ${i + 1} of the criteria v2 changed: "${rule.text.slice(0, 40)}…"`);
  });

  const table = doc.table({ heading: /^3\. Post-hoc re-reading/, header: V2_HEADER });
  mustCount(`${REVIEW}: rows of the re-reading table`, table.cells, 5);
  const columns = [
    { model: '1.0', criteria: 'v1' },
    { model: '1.0', criteria: 'v2' },
    { model: '1.1', criteria: 'v1' },
    { model: '1.1', criteria: 'v2' },
  ];
  const cells = [];
  table.cells.slice(0, 4).forEach((row) => {
    const claim = row[0];
    if (!/^A[1248]$/.test(claim)) throw new Error(`${REVIEW}: unexpected claim "${claim}" in the re-reading table`);
    columns.forEach((col, k) => {
      const m = capture(row[k + 1], /^([✓✗])(?: \((.*)\))?$/, REVIEW, `the mark of ${claim} for ${col.model} ${col.criteria}`);
      const detail = m[2] ?? null;
      const lead = detail === null ? null : new RegExp(`^(${NUM})(×)?`).exec(detail);
      cells.push({
        claim,
        model: col.model,
        criteria: col.criteria,
        holds: m[1] === '✓',
        value: lead ? en(lead[1]) : null,
        unit: lead ? (lead[2] ? 'times' : 'fraction') : null,
        detailKey: detail === null ? null : `validation.criteriaV2.cell.${col.model.replace('.', '')}.${col.criteria}.${claim}`,
      });
    });
  });
  const reading = table.cells[4];
  if (reading[0] !== 'reading') throw new Error(`${REVIEW}: last row of the re-reading table is not the reading`);
  const p10 = capture(reading[2], new RegExp(`bootstrap P of the three together (${NUM})`), REVIEW, 'the bootstrap probability of 1.0 under v2');
  const p11 = capture(reading[4], new RegExp(`\\(P (${NUM})\\)`), REVIEW, 'the bootstrap probability of 1.1 under v2');
  const readings = columns.map((col, k) => ({
    model: col.model,
    criteria: col.criteria,
    marketConditionsHold: k === 1 ? true : k === 3 ? false : null,
    domainConfirmed: col.criteria === 'v1' ? false : null,
    bootstrapProbability: k === 1 ? en(p10[1]) : k === 3 ? en(p11[1]) : null,
    textKey: `validation.criteriaV2.reading.${col.model.replace('.', '')}.${col.criteria}`,
  }));
  if (!/^domain not confirmed$/.test(reading[1]) || !/^domain not confirmed$/.test(reading[3])) {
    throw new Error(`${REVIEW}: the v1 readings changed`);
  }
  if (!/^market conditions would hold, at the edge/.test(reading[2]) || !/^market conditions do not hold/.test(reading[4])) {
    throw new Error(`${REVIEW}: the v2 readings changed`);
  }

  const hold = plain(doc.text(/^4\. Sealed holdout/));
  const span = capture(hold, /event time in \[(\S+), (\S+)\)/, REVIEW, 'the holdout period');
  const frozen = capture(hold, /Frozen in commit (\w+) of the criteria repository \((\S+)\)/, REVIEW, 'the freeze of the holdout');
  const sha = capture(hold, /sha256 of the pre-registration file: (\w{64})/, REVIEW, 'the hash of the holdout pre-registration');
  const blocks = capture(hold, /The (\d+) six-hour blocks from 8 Nov 00Z to 30 Nov 18Z/, REVIEW, 'the holdout blocks');
  const seed = capture(hold, /seed (\d+) \+ i/, REVIEW, 'the holdout seeds');
  const least = capture(hold, /at least (\d+) judged windows over (\d+) UTC days/, REVIEW, 'the minimum of judged windows');
  const bands = capture(hold, /over the (\d+) windows of 21 Sep [–-] 7 Nov/, REVIEW, 'the windows of the holdout bands');
  const when = capture(hold, /not before (\S+); deadline (\d{4}-\d\d-\d\d)\./, REVIEW, 'the execution dates of the holdout');
  const labels = [...new Set([...hold.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((label) => /validated|inconclusive/.test(label)))];
  mustCount(`${REVIEW}: labels of the holdout`, labels, 5);
  capture(hold, /Until then, neither 1\.0 nor 1\.1 is called validated\./, REVIEW, 'the closing statement of the holdout');

  return {
    source: [
      textRef(REVIEW, '1. Audit'),
      textRef(REVIEW, '2. Criteria v2'),
      tableRef(REVIEW, '3. Post-hoc re-reading (not a validation)', V2_HEADER),
      textRef(REVIEW, '4. Sealed holdout of 8–30 November 2026 (pre-registered, pending)'),
    ],
    postHoc: true,
    isValidation: false,
    warningKey: 'validation.criteriaV2.warning',
    audit: {
      elements: Number(total[1]),
      sound: Number(classes[1]),
      defectiveByConstruction: Number(classes[2]),
      defective: classes[3].split(/,\s*/),
      genuineModelFailures: Number(classes[4]),
      genuine: classes[5].split(/,\s*/),
      both: [classes[6], classes[7]],
      realMidVMaxBp: en(realMax[1]),
      readingKey: 'validation.criteriaV2.audit',
    },
    rules: ruleIds.map((id) => ({ id, textKey: `validation.criteriaV2.rule.${id}` })),
    unchangedClaims: ['A2', 'A3', 'A5', 'A6', 'A7', 'A8'],
    segment: 'oos',
    cells,
    readings,
    readingKey: 'validation.criteriaV2.reading',
    limitationsKey: 'validation.criteriaV2.limitations',
    holdout: {
      state: 'pending',
      period: { from: span[1], toExclusive: span[2] },
      sixHourBlocks: Number(blocks[1]),
      seedBase: Number(seed[1]),
      minJudgedWindows: Number(least[1]),
      minDays: Number(least[2]),
      bandsFromWindows: Number(bands[1]),
      frozenCommit: frozen[1],
      frozenAt: frozen[2],
      preregistrationSha256: sha[1],
      notBefore: when[1],
      deadline: when[2],
      labelKeys: ['domain_validated', 'conditions_validated_ranking_fails', 'conditions_validated_ranking_not_evaluated', 'not_validated', 'inconclusive'].map(
        (id) => `validation.holdout.label.${id}`,
      ),
      whatKey: 'validation.holdout.what',
      rulesKey: 'validation.holdout.rules',
    },
  };
}

const JUDGE_HEADER = ['Segment', 'A1', 'A2', 'A4', 'A5', 'A6', 'A7', 'A8', 'domain'];

function buildJudgementsBySegment(sources) {
  const table = sources.markdown(COMPARE).table({ heading: /^5\. Six-hour windows, 21 September/, header: JUDGE_HEADER });
  mustCount(`${COMPARE}: rows of the judgement table`, table.cells, 6);
  const ids = [
    [/^design \(30\)$/, 'design'],
    [/^calibration \(58\)$/, 'calibration'],
    [/^validation used \(39\)$/, 'validation_used'],
    [/^OOS \(83\)$/, 'oos'],
    [/^8 official windows, campaign seed$/, 'official_windows_campaign_seed'],
    [/^all \(180\)$/, 'all'],
  ];
  const rows = table.cells.map((cells, i) => {
    if (!ids[i][0].test(cells[0])) throw new Error(`${COMPARE}: row ${i + 1} of the judgement table is "${cells[0]}"`);
    const out = { segment: ids[i][1], v10: {}, v11: {} };
    JUDGE_HEADER.slice(1).forEach((claim, k) => {
      const m = capture(cells[k + 1], /^([SN]) → ([SN])$/, COMPARE, `the judgement of ${claim} in ${ids[i][1]}`);
      out.v10[claim] = m[1] === 'S';
      out.v11[claim] = m[2] === 'S';
    });
    return out;
  });
  return {
    source: [tableRef(COMPARE, '5. Six-hour windows, 21 September – 7 November (paired, pre-registered)', JUDGE_HEADER)],
    claims: JUDGE_HEADER.slice(1),
    rows,
    noteKey: 'validation.judgementsBySegment.note',
  };
}

const USE_FOR = [
  ['ranking', /relative comparison and ranking of simple strategies/],
  ['mechanics', /the mechanics of one-tick market making/],
  ['microstructure', /microstructure studies of BTCUSDT spot/],
];
const NOT_FOR = [
  ['absolute_pnl', /^absolute P&L/],
  ['large_orders', /^the cost of large orders/],
  ['fast_lead_lag', /^lead-lag below about 400 ms/],
  ['stress', /^stress:/],
  ['permanent_impact', /^permanent impact/],
  ['queue_or_depth', /queue position or depth/],
  ['multi_day', /^multi-day horizons/],
  ['other_assets', /^ETHUSDT or other assets/],
];

function buildUse(sources) {
  const doc = sources.markdown(CARD);
  const heading = /^4\. Use it for \/ do not use it for/;
  const use = doc.list(heading, { after: /^\*\*Use it for\*\*/ });
  const not = doc.list(heading, { after: /^\*\*Do not use it for\*\*/ });
  mustCount(`${CARD}: items of "Use it for"`, use, USE_FOR.length);
  mustCount(`${CARD}: items of "Do not use it for"`, not, NOT_FOR.length);
  const map = (items, spec, group) =>
    items.map((item, i) => {
      if (!spec[i][1].test(plain(item.text))) throw new Error(`${CARD}: item ${i + 1} of "${group}" changed: "${item.text.slice(0, 50)}…"`);
      return { id: spec[i][0], textKey: `validation.use.${group}.${spec[i][0]}` };
    });
  return {
    source: [textRef(CARD, '4. Use it for / do not use it for'), textRef(CARD, 'In one sentence')],
    summaryKey: 'validation.use.summary',
    useFor: map(use, USE_FOR, 'for'),
    doNotUseFor: map(not, NOT_FOR, 'notFor'),
  };
}

export function buildValidation(sources) {
  return {
    schema: 'marketlab-results/validation/1',
    status: buildStatus(sources),
    criteria: buildCriteria(sources),
    postOnly: buildPostOnly(sources),
    realVsModel: buildRealVsModel(sources),
    passThrough: buildPassThrough(sources),
    strategyControl: buildStrategyControl(sources),
    claims: buildClaims(sources),
    judgementsBySegment: buildJudgementsBySegment(sources),
    segments: buildSegments(sources),
    moments: buildMoments(sources),
    horizon: buildHorizon(sources),
    thetaHat: buildThetaHat(sources),
    criteriaV2: buildCriteriaV2(sources),
    use: buildUse(sources),
  };
}

const src = t.arr(t.ref('SourceRef'));
const period = t.obj({ from: t.str, to: t.str });
const simReal = t.obj({ sim: t.num, real: t.num });
const count = t.ref('Count');
const D1 = t.ref('Datum');

export const validationDefs = {
  ValidationCriterionCard: {
    doc: 'One of the criteria the model card names, with its values and band exactly as published.',
    type: t.obj({
      id: t.str,
      status: t.lit('fail', 'pass_at_limit'),
      nameKey: t.key,
      noteKey: t.key,
      windowsOut: count,
      sim: t.nullable(D1),
      band: t.nullable(D1),
      real: t.nullable(D1),
      bandPublished: t.bool,
      outOfSample: t.nullable(
        t.obj({ sim: t.nullable(t.num), real: t.nullable(t.num), fractionOut: t.nullable(t.num), windowsOut: t.nullable(count), passes: t.bool }),
      ),
    }),
  },
  ValidationClaim: {
    doc: 'A pre-registered claim of the domain of validity (A1–A8) with its out-of-sample judgement.',
    type: t.obj({
      id: t.str,
      inDomainRule: t.bool,
      judgement: t.lit('confirmed', 'confirmed_partial', 'confirmed_at_threshold', 'not_confirmed', 'not_confirmed_marginal', 'not_evaluable'),
      claimKey: t.key,
      marginKey: t.key,
      headline: t.arr(D1),
    }),
  },
  ValidationBlock: {
    doc: 'Validation of the 1.0 reference model: only what the repository publishes.',
    type: t.obj({
      schema: t.lit('marketlab-results/validation/1'),
      status: t.obj({
        source: src,
        model: t.str,
        release: t.str,
        state: t.lit('valid_in_design_evaluation_not_confirmed_out_of_sample_holdout_pending'),
        labelKey: t.key,
        detailKey: t.key,
        oneSentenceKey: t.key,
        outOfSample: t.obj({ domainConfirmed: t.bool, period, windows: t.int, days: t.int }),
        holdout: t.obj({ state: t.lit('pending'), period }),
      }),
      criteria: t.obj({
        source: src,
        withinBand: t.int,
        total: t.int,
        designWindows: t.int,
        allowedWindowsOut: t.int,
        inSample: t.bool,
        bandsPublished: t.bool,
        readingKey: t.key,
        cards: t.arr(t.ref('ValidationCriterionCard')),
        oneMoreWindowWouldGive: count,
        engineEquivalence: t.obj({
          seedSets: t.int,
          windows: t.int,
          withinBand: count,
          sameFailingSet: t.bool,
          perWindowValuesFailed: count,
          trackingChecksFailed: count,
          localRawCount: count,
          notMeasurableLocally: t.str,
          verdictKey: t.key,
        }),
      }),
      postOnly: t.obj({
        source: src,
        limit: t.num,
        window: t.str,
        prototype: t.num,
        otherWindowsAtMost: t.num,
        rustEngine: t.num,
        probabilityAboveLimitPerBlock: t.obj({ value: t.num, ci95: t.nullable(t.ref('Interval')), range: t.ref('Interval') }),
        probabilityAboveLimit12Z: t.obj({ value: t.num, ci95: t.nullable(t.ref('Interval')), range: t.ref('Interval') }),
        readingKey: t.key,
      }),
      realVsModel: t.obj({
        source: src,
        tableRows: t.int,
        rows: t.arr(t.obj({ id: t.str, labelKey: t.key, model: t.arr(D1), real: t.arr(D1) })),
        takerCostRatioByBucket: t.arr(t.obj({ bucketUsd: t.ref('Interval'), ratio: t.num })),
        notesKey: t.key,
      }),
      passThrough: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        modelSeriesKey: t.key,
        realSeriesKey: t.key,
        readingKey: t.key,
        rows: t.arr(t.obj({ horizonS: t.int, model: t.ref('Estimate'), real: t.ref('Estimate') })),
      }),
      strategyControl: t.obj({
        source: src,
        strategies: t.int,
        windows: t.int,
        rankingMatchesReal: count,
        orderByNetUsdt: t.arr(t.str),
        orderByGrossBp: t.arr(t.str),
        earlierModel: t.obj({ criteriaWithinBand: count, rankingMatchesReal: count }),
        unit: t.ref('UnitId'),
        rows: t.arr(t.obj({ id: t.str, nameKey: t.key, pnlBp: simReal, simOverReal: t.nullable(t.num), hitRate: t.nullable(simReal) })),
        readingKey: t.key,
        caveatKey: t.key,
      }),
      claims: t.obj({
        source: src,
        segment: t.lit('oos'),
        criteria: t.lit('v1'),
        preRegistered: t.bool,
        rows: t.arr(t.ref('ValidationClaim')),
        judgementLabelKeys: t.rec(t.key),
        bootstrapProbability: t.obj({ A4: t.num, A8: t.num, A1: t.num, A1CountingSpreadMedianWithinBand: t.num }),
        bootstrapNoteKey: t.key,
      }),
      judgementsBySegment: t.obj({
        source: src,
        claims: t.arr(t.str),
        rows: t.arr(t.obj({ segment: t.str, v10: t.rec(t.bool), v11: t.rec(t.bool) })),
        noteKey: t.key,
      }),
      segments: t.obj({
        source: src,
        measurableCriteria: t.int,
        thresholdBp: t.num,
        xDev: t.arr(
          t.obj({
            segment: t.str,
            period: t.nullable(period),
            windows: t.int,
            days: t.int,
            xDevSim: t.num,
            xDevReal: t.num,
            realMinusSim: t.num,
            segmentXDev: t.int,
            failingCriteria: t.arr(t.str),
          }),
        ),
        detail: t.arr(
          t.obj({
            segment: t.str,
            beta1s: simReal,
            beta10s: simReal,
            beta60s: simReal,
            depthRealOverSim: t.obj({ at1bp: t.num, at5bp: t.num, at10bp: t.num }),
            midVSimBp: t.obj({ median: t.num, max: t.num }),
            windowsWithinThreshold: count,
          }),
        ),
        xDevDropDesignToOos: simReal,
        tracking: t.arr(t.obj({ id: t.str, unit: t.ref('UnitId'), design: t.num, oos: t.num })),
        midVLevelBp: t.obj({ simRange: t.ref('Interval'), realDesign: t.num, realOos: t.num, oosWindowsSimAboveReal: count }),
        largestMidVBp: t.obj({ value: t.num, windows: t.int }),
        oosWindowsAboveThreshold: t.arr(t.obj({ window: t.str, midVBp: t.num })),
        seedSensitivity: t.obj({ window: t.str, campaignSeedBp: t.num, originalSeedBp: t.num }),
        readingKey: t.key,
        trackingKey: t.key,
        stabilityKey: t.key,
      }),
      moments: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        blocks: t.int,
        period,
        definitionKey: t.key,
        readingKey: t.key,
        rows: t.arr(t.obj({ moment: t.str, c99h1: t.num, thetaHat: t.num })),
      }),
      horizon: t.obj({
        source: src,
        thresholdBp: t.num,
        rows: t.arr(
          t.obj({
            run: t.lit('L1', 'L2', 'L3'),
            model: t.lit('c99h1', 'theta_hat'),
            start: t.str,
            hours: t.int,
            seeds: t.int,
            blocksDecoupled: count,
            maxMeanMidVBp: t.num,
          }),
        ),
        l3: t.obj({ sustainedEpisodeBp: t.num, finalDriftBp: t.arr(t.num) }),
        readings: t.arr(t.obj({ run: t.lit('L1', 'L2', 'L3'), verdict: t.lit('stable', 'decouples'), textKey: t.key })),
        readingKey: t.key,
      }),
      thetaHat: t.obj({
        source: src,
        released: t.bool,
        criteriaWithinBand: t.obj({ c99h1: count, thetaHat: count }),
        thetaHatNewFailures: t.arr(t.obj({ criterion: t.str, windowsOut: count })),
        rows: t.arr(
          t.obj({ id: t.str, labelKey: t.key, c99h1: t.arr(D1), thetaHat: t.arr(D1), reading: t.lit('better', 'worse', 'same', 'mixed') }),
        ),
        readingLabelKeys: t.obj({ better: t.key, worse: t.key, same: t.key, mixed: t.key }),
        parameters: t.arr(
          t.obj({
            parameter: t.str,
            qualifier: t.nullable(t.str),
            c99h1: t.nullable(t.num),
            thetaHat: t.num,
            onRangeBoundary: t.bool,
            boundary: t.nullable(t.lit('range_limit', 'endogeneity_cap')),
            interval95: t.ref('Interval'),
          }),
        ),
        parametersOnBoundary: t.obj({ count: t.int, rangeLimits: t.int, endogeneityCap: t.arr(t.str) }),
        parametersNoteKey: t.key,
        readingKey: t.key,
      }),
      criteriaV2: t.obj({
        source: src,
        postHoc: t.bool,
        isValidation: t.bool,
        warningKey: t.key,
        audit: t.obj({
          elements: t.int,
          sound: t.int,
          defectiveByConstruction: t.int,
          defective: t.arr(t.str),
          genuineModelFailures: t.int,
          genuine: t.arr(t.str),
          both: t.arr(t.str),
          realMidVMaxBp: t.num,
          readingKey: t.key,
        }),
        rules: t.arr(t.obj({ id: t.str, textKey: t.key })),
        unchangedClaims: t.arr(t.str),
        segment: t.lit('oos'),
        cells: t.arr(
          t.obj({
            claim: t.str,
            model: t.lit('1.0', '1.1'),
            criteria: t.lit('v1', 'v2'),
            holds: t.bool,
            value: t.nullable(t.num),
            unit: t.nullable(t.ref('UnitId')),
            detailKey: t.nullable(t.key),
          }),
        ),
        readings: t.arr(
          t.obj({
            model: t.lit('1.0', '1.1'),
            criteria: t.lit('v1', 'v2'),
            marketConditionsHold: t.nullable(t.bool),
            domainConfirmed: t.nullable(t.bool),
            bootstrapProbability: t.nullable(t.num),
            textKey: t.key,
          }),
        ),
        readingKey: t.key,
        limitationsKey: t.key,
        holdout: t.obj({
          state: t.lit('pending'),
          period: t.obj({ from: t.str, toExclusive: t.str }),
          sixHourBlocks: t.int,
          seedBase: t.int,
          minJudgedWindows: t.int,
          minDays: t.int,
          bandsFromWindows: t.int,
          frozenCommit: t.str,
          frozenAt: t.str,
          preregistrationSha256: t.str,
          notBefore: t.str,
          deadline: t.str,
          labelKeys: t.arr(t.key),
          whatKey: t.key,
          rulesKey: t.key,
        }),
      }),
      use: t.obj({
        source: src,
        summaryKey: t.key,
        useFor: t.arr(t.obj({ id: t.str, textKey: t.key })),
        doNotUseFor: t.arr(t.obj({ id: t.str, textKey: t.key })),
      }),
    }),
  },
};

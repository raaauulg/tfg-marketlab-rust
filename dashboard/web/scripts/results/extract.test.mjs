// The extracted blocks: schema, row counts, known values, accounting identity, source lock and failure modes.

import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BLOCKS, buildAll, DEFAULT_OUT, DEFAULT_REPO, DEFS, LOCK_FILE, lockDifferences } from './extract.mjs';
import { validate } from './lib/schema.mjs';
import { sha256File } from './lib/sources.mjs';

const built = buildAll();
const { validation, xover, mlfilter } = built.blocks;
const near = (actual, expected, tolerance = 5e-7) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected} ± ${tolerance}`);
const rowOf = (rows, where) => {
  const found = rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
  assert.equal(found.length, 1, `expected one row for ${JSON.stringify(where)}, found ${found.length}`);
  return found[0];
};

// --- schema ---------------------------------------------------------------------------------------------------------------

test('every block matches its schema, and the schema rejects a wrong block', () => {
  for (const block of BLOCKS) {
    assert.deepEqual(validate(built.blocks[block.id], DEFS[block.type].type, DEFS).errors, [], block.id);
  }
  const broken = structuredClone(validation);
  broken.criteria.withinBand = '18';
  broken.criteria.extra = 1;
  delete broken.criteria.total;
  assert.deepEqual(validate(broken, DEFS.ValidationBlock.type, DEFS).errors, [
    '$.criteria.withinBand: expected integer',
    '$.criteria.total: missing',
    '$.criteria.extra: not in the schema',
  ]);
});

test('every block and sub-block says where it comes from', () => {
  for (const block of BLOCKS) {
    for (const [name, part] of Object.entries(built.blocks[block.id])) {
      if (name === 'schema') continue;
      assert.ok(Array.isArray(part.source) && part.source.length > 0, `${block.id}.${name} has no source`);
      for (const ref of part.source) {
        assert.ok(ref.file in built.lock.files, `${block.id}.${name} cites ${ref.file}, which the extractor did not read`);
        if (ref.kind === 'markdown-table') assert.ok(ref.heading && ref.table, `${block.id}.${name}: a Markdown table needs heading and header`);
      }
    }
  }
});

// --- row counts -----------------------------------------------------------------------------------------------------------

test('row counts of the validation block', () => {
  const counts = {
    'criteria.cards': 4,
    'realVsModel.rows': 11, // 9 table rows; two of them hold two measures each
    'realVsModel.takerCostRatioByBucket': 4,
    'passThrough.rows': 3,
    'strategyControl.rows': 3,
    'claims.rows': 9,
    'judgementsBySegment.rows': 6,
    'segments.xDev': 5,
    'segments.detail': 3,
    'segments.tracking': 3,
    'segments.oosWindowsAboveThreshold': 4,
    'moments.rows': 17,
    'horizon.rows': 5,
    'thetaHat.rows': 14,
    'thetaHat.parameters': 10,
    'criteriaV2.rules': 7,
    'criteriaV2.cells': 16,
    'criteriaV2.readings': 4,
    'criteriaV2.holdout.labelKeys': 5,
    'use.useFor': 3,
    'use.doNotUseFor': 8,
  };
  for (const [where, expected] of Object.entries(counts)) {
    const list = where.split('.').reduce((o, k) => o[k], validation);
    assert.equal(list.length, expected, `validation.${where}`);
  }
  assert.equal(validation.realVsModel.tableRows, 9);
});

test('row counts of the crossover block', () => {
  const counts = {
    'meta.headline': 17,
    'meta.full': 22,
    'definitions.environments': 7,
    'definitions.strategies': 22,
    'definitions.feeTables': 4,
    'definitions.execution': 5,
    'verdicts.hypotheses': 4,
    'verdicts.twoLeg': 3,
    'verdicts.sensitivityWithoutT2T6.hypotheses': 4,
    'rankings.rows': 28, // 4 fee tables × 7 environments
    'concordance.rows': 40, // 4 fee tables × 10 pairs
    'concordance.bootstrap.rows': 3,
    'decomposition.rows': 88, // 4 fee tables × 22 entries
    'decomposition.significance.rows': 17,
    'pnl.rows': 616, // 22 entries × 7 environments × 4 fee tables
    'turnover.rows': 17,
    'turnover.terciles': 3,
    'execution.rows': 200, // 4 fee tables × 2 sizes × 5 environments × 5 entries
    'execution.orders': 40,
    'execution.concordanceWithR3': 24,
    'execution.squareRootReference.rows': 12,
    'latencyAnnex.rows': 20,
    'reliability.reliability': 24,
    'reliability.ceiling': 12,
    'reliability.detail': 16,
    'fidelity.quantiles': 16,
    'fidelity.vpinDefinedFraction': 2,
    'fidelity.activeWindows': 10,
    'exploratory.m2fa.rows': 16,
    'exploratory.twoLegSensitivity.rows': 13,
    'exploratory.seedDivergence.rows': 20,
    'deviations.items': 7,
    'conclusions.items': 3,
  };
  for (const [where, expected] of Object.entries(counts)) {
    const list = where.split('.').reduce((o, k) => o[k], xover);
    assert.equal(list.length, expected, `xover.${where}`);
  }
  for (const row of xover.rankings.rows) {
    assert.equal(row.headlineOrder.length, 17);
    assert.equal(row.fullOrder.length, 22);
    assert.equal(Object.keys(row.meanBp).length, 22);
  }
});

test('row counts of the filtering block', () => {
  const counts = {
    'meta.tracks': 4,
    'meta.entries': 18, // 3 + 4 + 5 + 3 filters and the 3 unfiltered bases
    'summary.rows': 5,
    'summary.conclusionKeys': 5,
    'costs.roundTrip': 2,
    'acceptance.passiveFill.byEntry': 3,
    'grossEdge.rows': 35, // 20 rows of track1 and 15 of track3
    'grossEdge.bases': 15,
    'topQuantile.rows': 3,
    'topQuantile.passiveFillWithin5s': 2,
    'pnl.rows': 360, // 18 entries × 5 environments × 4 fee tables
    'delta.rows': 540,
    'acceptance.rows': 75,
    'envDiff.rows': 360,
    'concordance.rows': 64,
    'dislocation.byEnv': 5,
    'dislocation.envDifferences': 10,
    'programs.rows': 3,
    'mechanisms.rows': 7,
    'hypotheses.rows': 29,
  };
  for (const [where, expected] of Object.entries(counts)) {
    const list = where.split('.').reduce((o, k) => o[k], mlfilter);
    assert.equal(list.length, expected, `mlfilter.${where}`);
  }
});

// --- known values: validation ---------------------------------------------------------------------------------------------

test('validation: 18 of 21 criteria and the named cards as published', () => {
  const c = validation.criteria;
  assert.deepEqual([c.withinBand, c.total, c.designWindows, c.allowedWindowsOut], [18, 21, 8, 2]);
  assert.equal(c.bandsPublished, false);
  const card = (id) => rowOf(c.cards, { id });
  assert.deepEqual(card('F0-1').windowsOut, { count: 7, total: 8 });
  assert.deepEqual(card('F0-1').sim.range, [5.15, 5.25]);
  assert.equal(card('F0-1').band.value, 5.146);
  assert.deepEqual(card('F0-1').real.range, [2.5, 3.6]);
  assert.deepEqual(card('sign_acf_10_100').windowsOut, { count: 8, total: 8 });
  assert.deepEqual(card('sign_acf_10_100').sim.range, [0.306, 0.513]);
  assert.deepEqual(card('sign_acf_10_100').band.range, [0.521, 0.743]);
  assert.deepEqual(card('spread_1tick_fraction').windowsOut, { count: 4, total: 8 });
  assert.equal(card('spread_1tick_fraction').band, null); // its band is not published: nothing is invented
  // Bands are shown only where the model card states them; without a band there is no value to set against it.
  assert.deepEqual(c.cards.map((x) => [x.id, x.bandPublished]), [['F0-1', true], ['sign_acf_10_100', true], ['spread_1tick_fraction', false], ['acf1_r10s', false]]);
  for (const x of c.cards) if (!x.bandPublished) assert.deepEqual([x.sim, x.band, x.real], [null, null, null], x.id);
  assert.deepEqual(card('acf1_r10s').windowsOut, { count: 2, total: 8 });
  assert.equal(card('acf1_r10s').status, 'pass_at_limit');
  assert.deepEqual(c.cards.filter((x) => x.status === 'fail').map((x) => x.id), ['F0-1', 'sign_acf_10_100', 'spread_1tick_fraction']);
  assert.equal(validation.status.outOfSample.domainConfirmed, false);
  assert.equal(validation.status.holdout.state, 'pending');
});

test('validation: pass-through beta at 1, 10 and 60 s against the real market', () => {
  const [b1, b10, b60] = validation.passThrough.rows;
  assert.deepEqual(b1, { horizonS: 1, model: { value: 0.443, ci95: [0.428, 0.455] }, real: { value: 0.761, ci95: null } });
  assert.deepEqual([b10.horizonS, b10.model.value, b10.real.value, b10.model.ci95], [10, 0.842, 0.918, null]);
  assert.deepEqual([b60.horizonS, b60.model.value, b60.real.value], [60, 0.952, 0.976]);
  // The model-card table carries the same figures.
  const beta = rowOf(validation.realVsModel.rows, { id: 'beta_1s' });
  assert.deepEqual(rowOf(beta.model, { id: 'rust' }).ci95, [0.428, 0.455]);
  assert.equal(rowOf(beta.model, { id: 'rust' }).value, 0.443);
  assert.equal(rowOf(beta.real, { id: 'pooled' }).value, 0.761);
  assert.equal(rowOf(rowOf(validation.realVsModel.rows, { id: 'jump_cover_50' }).model, { id: 'value' }).value, 390);
  assert.deepEqual(rowOf(rowOf(validation.realVsModel.rows, { id: 'hf_battery' }).model, { id: 'within_band' }).count, { count: 15, total: 21 });
});

test('validation: claims A1–A8, segments and tracking', () => {
  const judgement = Object.fromEntries(validation.claims.rows.map((r) => [r.id, r.judgement]));
  assert.deepEqual(judgement, {
    A1: 'not_confirmed',
    A2: 'confirmed_partial',
    A3: 'not_evaluable',
    A4: 'not_confirmed_marginal',
    A5: 'confirmed',
    A6: 'confirmed',
    A7: 'confirmed',
    A8: 'confirmed_at_threshold',
    domain: 'not_confirmed',
  });
  const a8 = rowOf(validation.claims.rows, { id: 'A8' }).headline;
  assert.deepEqual(rowOf(a8, { id: 'windows_within' }).count, { count: 79, total: 83 });
  assert.equal(rowOf(a8, { id: 'mid_v_threshold' }).value, 1.2);
  assert.equal(rowOf(a8, { id: 'fraction_within' }).value, 0.952);

  const oos = rowOf(validation.segments.xDev, { segment: 'oos' });
  assert.deepEqual([oos.xDevSim, oos.xDevReal, oos.windows, oos.days], [15.72, 16.9, 83, 22]);
  const design = rowOf(validation.segments.xDev, { segment: 'design' });
  assert.deepEqual([design.xDevSim, design.xDevReal], [17.57, 19.13]);
  const detail = rowOf(validation.segments.detail, { segment: 'oos' });
  assert.deepEqual(detail.windowsWithinThreshold, { count: 79, total: 83 }); // |mid − V| ≤ 1.2 bp
  assert.equal(validation.segments.thresholdBp, 1.2);
  assert.deepEqual(detail.beta1s, { sim: 0.447, real: 0.728 });
  assert.deepEqual(detail.midVSimBp, { median: 0.63, max: 1.63 });
  assert.deepEqual(validation.segments.oosWindowsAboveThreshold.map((w) => w.midVBp), [1.39, 1.2016, 1.63, 1.49]);

  const oosJudged = rowOf(validation.judgementsBySegment.rows, { segment: 'oos' });
  assert.deepEqual(oosJudged.v10, { A1: false, A2: true, A4: false, A5: true, A6: true, A7: true, A8: true, domain: false });
});

test('validation: moments, horizon, calibration candidate, criteria v2 and holdout', () => {
  assert.equal(validation.moments.blocks, 37);
  assert.deepEqual(rowOf(validation.moments.rows, { moment: 'depth_10bp' }), { moment: 'depth_10bp', c99h1: -21.83, thetaHat: -16.19 });
  assert.deepEqual(rowOf(validation.moments.rows, { moment: 'beta_1s' }), { moment: 'beta_1s', c99h1: -2.44, thetaHat: -2.44 });

  const run = (id, model) => rowOf(validation.horizon.rows, { run: id, model });
  assert.deepEqual(run('L1', 'c99h1').blocksDecoupled, { count: 0, total: 12 });
  assert.deepEqual(run('L2', 'c99h1').blocksDecoupled, { count: 10, total: 32 });
  assert.deepEqual(run('L3', 'c99h1').blocksDecoupled, { count: 25, total: 56 });
  assert.equal(run('L3', 'c99h1').maxMeanMidVBp, 294.2);
  assert.deepEqual([run('L2', 'theta_hat').start, run('L2', 'theta_hat').hours], ['2026-10-10T00Z', 96]); // "same" resolved
  assert.deepEqual(validation.horizon.l3.finalDriftBp, [85, 188, 294]);

  assert.deepEqual(validation.thetaHat.criteriaWithinBand, { c99h1: { count: 18, total: 21 }, thetaHat: { count: 15, total: 21 } });
  assert.equal(rowOf(validation.thetaHat.parameters, { parameter: 'gain_fast' }).onRangeBoundary, true);
  assert.deepEqual(validation.thetaHat.parametersOnBoundary, { count: 5, rangeLimits: 4, endogeneityCap: ['gain_fast'] });
  assert.deepEqual(validation.thetaHat.parameters.filter((x) => x.boundary === 'range_limit').map((x) => x.parameter), ['quote_notional', 'deep_lo_bps', 'snap_ticks', 'rs_p_start']);
  assert.deepEqual(rowOf(validation.thetaHat.parameters, { parameter: 'deep_size' }).interval95, [752, 2255]);

  const v2 = validation.criteriaV2;
  assert.equal(v2.postHoc, true);
  assert.equal(v2.isValidation, false);
  assert.deepEqual(v2.cells.filter((c) => c.model === '1.0' && c.criteria === 'v2').map((c) => [c.claim, c.holds]), [['A1', true], ['A2', true], ['A4', true], ['A8', true]]);
  assert.equal(rowOf(v2.cells, { model: '1.0', criteria: 'v2', claim: 'A4' }).value, 1.39);
  assert.equal(rowOf(v2.readings, { model: '1.0', criteria: 'v2' }).bootstrapProbability, 0.41);
  assert.equal(v2.holdout.state, 'pending');
  assert.deepEqual(v2.holdout.period, { from: '2026-11-08T00:00Z', toExclusive: '2026-12-01T00:00Z' });
  assert.deepEqual([v2.audit.elements, v2.audit.sound, v2.audit.defectiveByConstruction, v2.audit.genuineModelFailures], [30, 21, 7, 2]);
});

// --- known values: crossover ----------------------------------------------------------------------------------------------

test('crossover: concordance with VIP9', () => {
  const rho = (pair) => rowOf(xover.concordance.rows, { fee: 'vip9', pair });
  near(rho('R2~R3').spearman.value, 0.941176);
  near(rho('R2~R3').spearman.ci95[0], 0.931373);
  near(rho('R2~R3').spearman.ci95[1], 0.963235);
  near(rho('R1~R3').spearman.value, 0.838, 5e-4);
  near(rho('R3sh2~R3').spearman.value, 0.971, 5e-4);
  near(rho('R2~R3').kendallB.value, 0.794118);
  assert.equal(rho('R2lo~R3').spearman.value, rho('R2~R3').spearman.value); // the impact of R2 does not change the ranking
  const boot = rowOf(xover.concordance.bootstrap.rows, { pair: 'R2~R3' });
  assert.deepEqual([boot.p2_5, boot.p50, boot.p97_5, boot.fractionAtMost0_5, boot.fractionAtLeast0_9], [0.931373, 0.941176, 0.963235, 0, 1]);
});

test('crossover: H1 and H2 confirmed, H3 and H4 not; D1–D3 not', () => {
  const v = xover.verdicts;
  assert.deepEqual(v.hypotheses.map((h) => [h.id, h.verdict, h.reject]), [
    ['H1', 'confirmed', true],
    ['H2', 'confirmed', true],
    ['H3', 'not_confirmed', false],
    ['H4', 'not_confirmed', false],
  ]);
  const [h1, h2, h3, h4] = v.hypotheses;
  near(h1.estimate.value, 0.941176);
  assert.deepEqual([h1.pHolm, h1.pBelow, h1.nullBound, h1.informative], [0, 1e-4, 0.5, true]);
  near(h2.estimate.value, 0.102941);
  near(h3.estimate.value, 0.970588);
  assert.deepEqual([h3.pHolm, h3.nullBound, h3.alternative], [1, 0.9, 'less']);
  near(h4.estimate.value, -2138.9, 0.05);
  near(v.h1.fisherCi95[0], 0.836, 5e-4);
  near(v.h1.fisherCi95[1], 0.98, 5e-4);
  assert.deepEqual(v.h4, { chosenByR1: 'T1b', rankInR3: 3, regretBp: 29, rangeR3Bp: 8670 });
  assert.deepEqual(v.twoLeg.map((d) => [d.id, d.verdict]), [['D1', 'not_confirmed'], ['D2', 'not_confirmed'], ['D3', 'not_confirmed']]);
  // D2 is the places gained by P2: its rank in R2 minus its rank in R3 (5th to 7th, so −2).
  assert.deepEqual(v.twoLeg[1].ranks, { statistic: 'places_gained', rankInR2: 5, rankInR3: 7, preregisteredFormulaHasOppositeSign: true });
  assert.equal(v.twoLeg[1].ranks.rankInR2 - v.twoLeg[1].ranks.rankInR3, v.twoLeg[1].estimate.value);
  assert.deepEqual([v.twoLeg[0].ranks, v.twoLeg[2].ranks], [null, null]);
  near(v.twoLeg[0].estimate.value, -0.245, 5e-4);
  assert.equal(v.twoLeg[1].estimate.value, -2);
  near(v.twoLeg[2].estimate.value, -104.4, 0.05);
  const s = v.sensitivityWithoutT2T6;
  assert.equal(s.strategies, 15);
  assert.equal(s.sameVerdicts, true);
  near(s.hypotheses[0].estimate.value, 0.946, 5e-4);
  near(s.hypotheses[1].estimate.value, 0.15, 5e-4);
  near(s.hypotheses[2].estimate.value, 0.957, 5e-4);
});

test('crossover: decomposition of M1 and P2 with VIP9, and the headline order of the Romano–Wolf arrays', () => {
  const m1 = rowOf(xover.decomposition.rows, { fee: 'vip9', strategy: 'M1' });
  near(m1.costs, 31964.5, 0.05);
  near(m1.fidelity, -43.66, 0.005);
  near(m1.response, 668.889, 0.0005);
  near(m1.total, 32589.7, 0.05);
  const p2 = rowOf(xover.decomposition.rows, { fee: 'vip9', strategy: 'P2' });
  near(p2.response, -123.23, 0.005);

  const sig = xover.decomposition.significance.rows;
  assert.deepEqual(sig.map((r) => r.strategy), ['M1', 'M2', 'M3a', 'M3b', 'M4', 'M5', 'T1a', 'T1b', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'P1a', 'P1b', 'P2']);
  near(sig[0].responseBp, 668.889, 0.0005); // M1 first: the arrays of analysis.json carry no names
  near(sig[16].responseBp, -123.23, 0.005);
  assert.deepEqual(sig.filter((r) => r.significantWorseInR3).map((r) => r.strategy), ['P2']);
  assert.equal(rowOf(sig, { strategy: 'P2' }).pAdjusted, 0);
  assert.equal(rowOf(sig, { strategy: 'T4' }).pAdjusted, 0.1035);
  assert.deepEqual(sig.filter((r) => r.relevant).map((r) => r.strategy), ['T2', 'P2']);
  // The example of the reading: both figures over the 20 windows of the tiny column; the table term is over the 83.
  const example = xover.decomposition.significance.tinyExample;
  assert.deepEqual([example.strategy, example.windows, example.allWindows], ['M2', 20, 83]);
  near(example.responseTinyBp, 1136, 0.5);
  near(example.responseNormalBp, 1886, 0.5);
  near(example.responseAllWindowsBp, 2233, 0.5);
  near(rowOf(sig, { strategy: 'M1' }).tiny.responseTinyBp, 300.4, 0.05);
  near(rowOf(sig, { strategy: 'M2' }).tiny.responseTinyBp, 1135.6, 0.05);
  assert.equal(rowOf(sig, { strategy: 'M1' }).tiny.windows, 20);
});

test('crossover: accounting identity R3 − R1 = costs + fidelity + response for every entry and fee table', () => {
  const mean = new Map(xover.pnl.rows.map((r) => [`${r.strategy}|${r.env}|${r.fee}`, r.pnl.value]));
  let checked = 0;
  for (const row of xover.decomposition.rows) {
    const r1 = mean.get(`${row.strategy}|R1|${row.fee}`);
    const r3 = mean.get(`${row.strategy}|R3|${row.fee}`);
    // tab_pnl_completa.csv keeps six significant digits of each mean.
    const tolerance = 1.1e-5 * (Math.abs(r1) + Math.abs(r3)) + 1e-6;
    const sum = row.costs + row.fidelity + row.response;
    assert.ok(Math.abs(r3 - r1 - sum) <= tolerance, `${row.strategy}/${row.fee}: R3 − R1 = ${r3 - r1}, terms add up to ${sum}`);
    assert.ok(Math.abs(row.total - sum) <= 1e-7 * (1 + Math.abs(row.total)), `${row.strategy}/${row.fee}: total against the sum of the terms`);
    // Each term is itself a difference of published means.
    const r2 = mean.get(`${row.strategy}|R2|${row.fee}`);
    const sh = mean.get(`${row.strategy}|R3sh2|${row.fee}`);
    assert.ok(Math.abs(row.costs - (r2 - r1)) <= 1.1e-5 * (Math.abs(r1) + Math.abs(r2)) + 1e-6, `${row.strategy}/${row.fee}: costs`);
    assert.ok(Math.abs(row.fidelity - (sh - r2)) <= 1.1e-5 * (Math.abs(sh) + Math.abs(r2)) + 1e-6, `${row.strategy}/${row.fee}: fidelity`);
    assert.ok(Math.abs(row.response - (r3 - sh)) <= 1.1e-5 * (Math.abs(r3) + Math.abs(sh)) + 1e-6, `${row.strategy}/${row.fee}: response`);
    checked += 1;
  }
  assert.equal(checked, 22 * 4);
});

test('crossover: rankings, P&L and fee tables', () => {
  const r3 = rowOf(xover.rankings.rows, { fee: 'vip9', env: 'R3' });
  assert.deepEqual(r3.headlineOrder, ['T2', 'T6', 'T1b', 'T1a', 'M3a', 'M3b', 'P2', 'T3', 'M1', 'M4', 'T4', 'M2', 'M5', 'P1b', 'P1a', 'T7', 'T5']);
  assert.deepEqual(r3.fullOrder.slice(0, 4), ['T2', 'A0', 'A2', 'T6']);
  const r1 = rowOf(xover.rankings.rows, { fee: 'vip9', env: 'R1' });
  assert.deepEqual([r1.headlineRank.M1, r3.headlineRank.M1, r1.headlineRank.T1b, r3.headlineRank.T1b], [17, 9, 1, 3]);
  // With retail and VIP9 no headline strategy wins: every one loses, except T2, which does not trade in the simulated market.
  for (const row of xover.pnl.rows) {
    if ((row.fee !== 'vip9' && row.fee !== 'retail') || !xover.meta.headline.includes(row.strategy)) continue;
    const inactive = row.strategy === 'T2' && ['R3sh1', 'R3sh2', 'R3'].includes(row.env);
    assert.ok(inactive ? row.pnl.value === 0 : row.pnl.value < 0, `${row.strategy}/${row.env}/${row.fee}`);
  }
  assert.deepEqual(r3.headlineOrder[0], 'T2');
  assert.deepEqual(xover.rankings.headlineWithVip9, { anyWins: false, allLoseExcept: { strategy: 'T2', envs: ['R3sh1', 'R3sh2', 'R3'], meanBp: 0 } });
  assert.deepEqual(xover.pnl.winners.realFees, { fees: ['retail', 'vip9'], anyHeadlineWins: false, inactive: { strategy: 'T2', envs: ['R3sh1', 'R3sh2', 'R3'], pnlBp: 0 } });
  // With the rebate, two positive means in the environments of figure 4: M1 in R1 and M3a in R3, the latter not above zero.
  const rebate = xover.pnl.winners.rebate;
  assert.deepEqual(rebate.figureEnvs, ['R1', 'R2', 'R3sh2', 'R3']);
  assert.deepEqual(rebate.positiveMeans.map((x) => [x.strategy, x.env, x.aboveZero]), [['M1', 'R1', true], ['M3a', 'R3', false]]);
  near(rebate.positiveMeans[1].pnl.value, 3.5, 0.05);
  near(rebate.positiveMeans[1].pnl.ci95[0], -22.3, 0.05);
  near(rebate.positiveMeans[1].pnl.ci95[1], 29.0, 0.05);
  assert.deepEqual(rebate.positiveMeansInOtherEnvs.map((x) => `${x.strategy}/${x.env}`), ['M1/R3sh1', 'M3b/R3sh1', 'M4/R3sh1']);
  const m1 = rowOf(xover.pnl.rows, { strategy: 'M1', env: 'R1', fee: 'retail' });
  assert.deepEqual(m1.pnl, { value: -291564, ci95: [-323004, -260113] });
  assert.equal(m1.windows, 83);
  assert.deepEqual([...new Set(xover.pnl.rows.map((r) => r.env))], ['R1', 'R2', 'R2lo', 'R2hi', 'R3sh1', 'R3sh2', 'R3']);

  const fee = (id) => rowOf(xover.definitions.feeTables, { id });
  assert.deepEqual(fee('vip9').spotBp, { maker: 1.1, taker: 2.3 });
  assert.deepEqual(fee('vip9').perpBp, { maker: 0, taker: 1.7 });
  assert.equal(fee('vip9').spotRoundTripBp.takerTaker, 4.6);
  assert.deepEqual(fee('vip9').spotRoundTripBp, { takerTaker: 4.6, makerTaker: 3.4, makerMaker: 2.2 });
  assert.deepEqual(fee('lp_rebate').spotBp, { maker: -0.8, taker: 2.3 });
  assert.equal(fee('lp_rebate').spotRoundTripBp.makerMaker, -1.6);
  assert.deepEqual(fee('retail').spotBp, { maker: 10, taker: 10 });
  assert.equal(xover.meta.primaryFee, 'vip9');
  assert.equal(built.lock.files['docs/fase2/PREREG.md'], xover.meta.preregistrationSha256); // the frozen pre-registration is the file read
});

test('crossover: fidelity, turnover, execution and annex', () => {
  const q = (market, study, quantile) => rowOf(xover.fidelity.quantiles, { market, study, quantile }).medianAcrossWindows;
  near(q('real', 'vpin', 50), 0.369, 5e-4);
  near(q('simulated', 'vpin', 50), 0.21, 5e-4);
  near(q('real', 'vpin', 99), 0.458, 5e-4);
  near(q('simulated', 'vpin', 99), 0.253, 5e-4);
  near(q('real', 'abs_ti_5s', 50), 0.818, 5e-4);
  near(xover.fidelity.t2Thresholds.vpinMin, 0.428, 5e-4);
  assert.equal(xover.fidelity.t2Thresholds.absTi5sMin, 0.7);
  assert.equal(rowOf(xover.fidelity.activeWindows, { strategy: 'T2', env: 'R3' }).fractionOfWindowsActive, 0);
  near(rowOf(xover.fidelity.activeWindows, { strategy: 'T2', env: 'R1' }).fractionOfWindowsActive, 0.63, 5e-3);

  near(xover.turnover.spearmanTurnoverVsPnlR3, -0.97, 5e-4);
  near(xover.turnover.partialSpearmanR2R3GivenTurnover, 0.328, 5e-4);
  assert.deepEqual(xover.turnover.terciles.map((x) => Math.round(x.spearmanR2R3 * 100) / 100), [0.43, 0.9, 0.6]);

  const is = (env, entry, sizeBtc) => rowOf(xover.execution.rows, { fee: 'vip9', env, entry, sizeBtc }).isBp;
  near(is('R3sh1', 'E1', 10), 3.0, 0.005);
  near(is('R3sh2', 'E2', 50), 7.45, 0.005);
  near(is('R2', 'E2', 50), 12.48, 0.005);
  near(rowOf(xover.execution.rows, { fee: 'vip9', env: 'R3', entry: 'E2', sizeBtc: 50 }).filledFraction, 0.872332);
  near(rowOf(xover.execution.concordanceWithR3, { fee: 'vip9', sizeBtc: 10, pair: 'R1~R3' }).spearman, -0.6, 1e-9);
  near(xover.execution.squareRootReference.Y, 0.281, 5e-4);

  const t5 = rowOf(xover.latencyAnnex.rows, { strategy: 'T5', gridMs: 1 });
  assert.deepEqual([t5.netBpVip9, t5.fills, t5.windows, t5.latencyMs], [-12488.8, 140894, 4, 1]);
  assert.equal(rowOf(xover.latencyAnnex.rows, { strategy: 'T5', gridMs: 100 }).latencyMs, 2);
  assert.deepEqual(xover.latencyAnnex.finerGrids.tradeMoreAndLoseMore, ['T5', 'P1b']);
  assert.deepEqual(xover.latencyAnnex.finerGrids.loseMoreWithFewerFills, [{ strategy: 'T4', fillsAt1Ms: 32059.5, fillsAt100Ms: 35788 }]);
  near(rowOf(xover.reliability.reliability, { period: 'evaluation', env: 'R3', fee: 'vip9' }).spearmanBrown, 0.998773);
  near(rowOf(xover.exploratory.m2fa.rows, { fee: 'vip9', env: 'R3' }).m2faBp, -629, 0.5);
});

// --- known values: filtering ----------------------------------------------------------------------------------------------

test('filtering: round-trip cost against the gross edge per trade', () => {
  assert.deepEqual(mlfilter.costs.roundTrip[0], { fee: 'vip9', takerTaker: 4.6, makerTaker: 3.4, makerMaker: 2.2 });
  assert.equal(mlfilter.costs.roundTrip[1].makerMaker, -1.6);
  assert.deepEqual(mlfilter.costs.development.grossPerTradeBp, [0.07, 0.5]);
  // No filter and no base reaches the taker round trip in the real tape; the largest edge of all is the dislocation rule on the simulated market.
  assert.ok(mlfilter.grossEdge.rows.filter((r) => r.grossPerTrade && (r.env === 'R1' || r.env === 'R2')).every((r) => r.grossPerTrade.value < 4.6));
  assert.equal(mlfilter.grossEdge.largestGrossPerTrade, 5.69);
  assert.deepEqual(rowOf(mlfilter.grossEdge.rows, { entry: 't3_T5', env: 'R3' }).grossPerTrade, { value: 1.43, ci95: [1.38, 1.49] });
  assert.equal(rowOf(mlfilter.grossEdge.rows, { entry: 't1_T3', env: 'R3' }).grossPerTrade, null); // no trades: not evaluable
  assert.deepEqual(rowOf(mlfilter.grossEdge.bases, { base: 'T4', env: 'R2' }).grossPerTrade, { value: 0.06, ci95: [0.05, 0.07] });
  assert.deepEqual(mlfilter.topQuantile.rows.map((r) => r.top0_1Percent), [0.98, 0.99, 1.13]);
  assert.equal(mlfilter.topQuantile.largestTopQuantile, 1.13);
  assert.deepEqual(mlfilter.topQuantile.passiveFillWithin5s, [{ env: 'R1', T3: 0.75, T5: 0.69 }, { env: 'R2', T3: 0.11, T5: 0.14 }]);
});

test('filtering: official tables of the four tracks', () => {
  const pnl = (entry, env, fee) => rowOf(mlfilter.pnl.rows, { entry, env, fee }).pnl;
  near(pnl('t1_T4_gap', 'R3', 'vip9').value, 6.04, 0.005);
  near(pnl('t1_T4_gap', 'R3', 'vip9').ci95[0], 2.54, 0.005);
  near(pnl('t1_T4_gap', 'R1', 'vip9').value, -1.36, 0.005);
  near(pnl('t1_T4_gap', 'R2', 'vip9').value, -1.5, 0.005);
  assert.deepEqual(pnl('t0_T5', 'R3', 'vip9'), { value: 0, ci95: [0, 0] });
  near(pnl('T5', 'R3', 'vip9').value, -8670.4, 0.05);
  near(pnl('T5', 'R3', 'zero').value, 1010.7, 0.05);
  near(pnl('t3_T5', 'R3', 'vip9').value, -681.2, 0.05);
  const gain = rowOf(mlfilter.delta.rows, { entry: 't0_T3', versus: 'unfiltered', env: 'R3', fee: 'vip9' });
  near(gain.difference.value, 1302.8, 0.05);
  assert.equal(gain.pAtMostZero, 0);
  const fill = (entry, env) => rowOf(mlfilter.acceptance.rows, { entry, env }).passiveEntryFill;
  near(fill('t2_T5_x', 'R1'), 0.447, 5e-4);
  near(fill('t2_T5_x', 'R2'), 0.01, 5e-4);
  near(fill('t2_T5_x', 'R3'), 0.0023, 5e-5);
  near(fill('t3_T4', 'R1'), 0.78, 5e-4);
  near(fill('t3_T4', 'R2'), 0.671, 5e-4);
  near(fill('t3_T4', 'R3'), 0.272, 5e-4);
  // The summary gives the passive fill by entry, from R1 to R2 to R3, and it is the one of the official table.
  assert.deepEqual(mlfilter.acceptance.passiveFill.environments, ['R1', 'R2', 'R3']);
  assert.deepEqual(mlfilter.acceptance.passiveFill.byEntry.map((e) => [e.entry, e.publishedPercent.R1, e.publishedPercent.R2, e.publishedPercent.R3]), [
    ['t2_T5_x', 44.7, 1, 0.2],
    ['t2_T5_r1', 22.2, 6.5, 0.4],
    ['t3_T4', 78, 67.1, 27.2],
  ]);
  for (const e of mlfilter.acceptance.passiveFill.byEntry) {
    for (const env of ['R1', 'R2', 'R3sh1', 'R3sh2', 'R3']) assert.equal(e.fraction[env], fill(e.entry, env), `${e.entry}/${env}`);
    for (const env of ['R1', 'R2', 'R3']) near(e.publishedPercent[env], 100 * fill(e.entry, env), 0.05);
  }
  assert.equal(rowOf(mlfilter.acceptance.rows, { entry: 't0_T3', env: 'R3' }).windowsBasis, 'verification_windows');
  const diff = rowOf(mlfilter.envDiff.rows, { entry: 't1_T4_gap', pair: 'R3-R2', fee: 'zero' });
  near(diff.difference.value, 37.1, 0.005);
  near(rowOf(mlfilter.concordance.rows, { track: 'track1', fee: 'vip9', pair: 'R2~R3' }).spearman.value, 0.68, 0.005);
  assert.deepEqual(mlfilter.meta.neverTradesShortcut, {
    entries: ['t0_T3', 't0_T4', 't0_T5'],
    r3SessionsVerified: 15,
    r3SessionsIdenticalToShadow: 15,
    windowsSubstitutedPerEntry: 78,
    textKey: 'mlfilter.meta.neverTradesShortcut',
  });
});

test('filtering: the dislocation case, programs, mechanisms and verdicts', () => {
  const d = mlfilter.dislocation;
  assert.deepEqual([d.entry, d.thresholdBp, d.holdS, d.simulatedOverRealDislocations], ['t1_T4_gap', 5, 10, 13]);
  assert.deepEqual(d.r3WindowsWithoutAcceptance, { count: 14, total: 83 });
  const env = (id) => rowOf(d.byEnv, { env: id });
  assert.ok(env('R1').pnlVip9.value < 0 && env('R2').pnlVip9.value < 0 && env('R3').pnlVip9.value > 0 && env('R3sh1').pnlVip9.value > 0 && env('R3sh2').pnlVip9.value > 0);
  near(env('R3').acceptedPerWindow, 6.99, 0.005);
  near(env('R1').acceptedPerWindow, 0.53, 0.005);

  assert.deepEqual(mlfilter.programs.rows[0].conditions, [{ feature: 'gap2', operator: '<', threshold: -0.52 }, { feature: 'ret300', operator: '>', threshold: 14 }]);
  assert.deepEqual(mlfilter.programs.rows[1].action, { entry: 'passive', entryTtlS: 5, exit: 'passive', holdS: 30 });
  assert.deepEqual([mlfilter.programs.rows[1].acceptedPerWindow, mlfilter.programs.rows[1].filledPerWindow], [6.1, 0.54]);
  assert.deepEqual(mlfilter.programs.rows[2].developmentReplay.vip9, { value: -264.1, ci95: [-334.1, -198.3] });
  assert.deepEqual(rowOf(mlfilter.mechanisms.rows, { id: 'M5' }).pRomanoWolf, [{ value: 0.99, below: false }, { value: 1, below: false }, { value: 0.001, below: true }]);
  assert.equal(rowOf(mlfilter.mechanisms.rows, { id: 'M2' }).verdict, 'rejected_opposite_sign');

  const verdict = (track, id) => rowOf(mlfilter.hypotheses.rows, { track, id });
  assert.deepEqual([verdict('track0', 'H-a').verdict, verdict('track0', 'H-b').verdict], ['confirmed', 'not_confirmed']);
  assert.equal(verdict('track1', 'H3').verdict, 'mixed');
  assert.equal(verdict('track1', 'H4b').verdict, 'confirmed');
  assert.deepEqual([verdict('track2', 'H5').verdict, verdict('track2', 'H5').asPredicted], ['does_not_hold', false]);
  assert.equal(verdict('track2', 'H6').verdict, 'below_expected');
  assert.equal(verdict('track3', 'H3').verdict, 'not_confirmed');
  assert.deepEqual(mlfilter.hypotheses.rows.filter((r) => r.track === 'track3' && r.verdict === 'confirmed').map((r) => r.id), ['H1-T3', 'H1-T4', 'H1-T5', 'H5-T3', 'H5-T5']);
  // With VIP9 the only entries whose interval lies above zero are the dislocation rule in the simulated environments;
  // on the real tape (R1 and R2) no entry is above 0.01 bp per window.
  const above = mlfilter.pnl.rows.filter((r) => r.fee === 'vip9' && r.pnl.ci95[0] > 0).map((r) => `${r.entry}/${r.env}`);
  assert.deepEqual(above, ['t1_T4_gap/R3sh1', 't1_T4_gap/R3sh2', 't1_T4_gap/R3']);
  for (const row of mlfilter.pnl.rows) {
    if (row.fee === 'vip9' && (row.env === 'R1' || row.env === 'R2')) assert.ok(row.pnl.value < 0.01, `${row.entry}/${row.env}: ${row.pnl.value}`);
  }
});

// --- sealing --------------------------------------------------------------------------------------------------------------

test('nothing sealed is emitted: no window on or after 8 November 2026 and no ETHUSDT data', () => {
  for (const block of BLOCKS) {
    const text = built.files[block.file];
    for (const m of text.matchAll(/\b(2026)(\d\d)(\d\d)T\d\dZ\b|\b(2026)-(\d\d)-(\d\d)T\d\dZ\b/g)) {
      const stamp = `${m[1] ?? m[4]}-${m[2] ?? m[5]}-${m[3] ?? m[6]}`;
      assert.ok(stamp < '2026-11-08', `${block.file} names the window ${m[0]}`);
    }
    assert.doesNotMatch(text, /ETHUSDT/);
    assert.doesNotMatch(text, /(?<!scripts\/figures)\/data\/|scratch-operator|\/home\//); // no paths of the machine where the study ran
  }
  // Published results only, plus the configuration and the two source files the glossary cites for model parameters.
  for (const file of Object.keys(built.lock.files)) assert.match(file, /^(docs\/|scripts\/figures\/data\/|configs\/|scripts\/make_intensity\.py$|crates\/marketlab-c99h1\/src\/tape_follower\.rs$)/);
  for (const block of BLOCKS) {
    const cited = new Set();
    JSON.stringify(built.blocks[block.id], (key, value) => (key === 'file' && typeof value === 'string' ? cited.add(value) : value) && value);
    for (const file of cited) assert.match(file, /^(docs|scripts\/figures\/data)\//, `${block.id} cites ${file}`);
  }
});

// --- source lock and files on disk ----------------------------------------------------------------------------------------

test('SOURCES.lock.json: the sha256 of every source is the one recorded', () => {
  const lock = JSON.parse(readFileSync(path.join(DEFAULT_OUT, LOCK_FILE), 'utf8'));
  assert.equal(Object.keys(lock.files).length, 78);
  const changed = Object.entries(lock.files).filter(([file, hash]) => sha256File(path.join(DEFAULT_REPO, file)) !== hash).map(([file]) => file);
  assert.deepEqual(changed, [], 'published sources changed: review the blocks and run extract.mjs --update-lock');
  assert.deepEqual(lockDifferences(lock, built.lock), []);
});

test('the lock comparison reports changed, new and dropped sources', () => {
  const previous = { files: { 'docs/a.md': '11', 'docs/b.md': '22', 'docs/c.md': '33' } };
  const current = { files: { 'docs/a.md': '11', 'docs/b.md': 'ff', 'docs/d.md': '44' } };
  assert.deepEqual(lockDifferences(previous, current), ['changed: docs/b.md', 'new source: docs/d.md', 'no longer read: docs/c.md']);
});

test('the files in src/data/results are the output of the extractor', () => {
  for (const [name, text] of Object.entries(built.files)) {
    assert.ok(existsSync(path.join(DEFAULT_OUT, name)), `${name} is missing: run extract.mjs`);
    assert.ok(readFileSync(path.join(DEFAULT_OUT, name), 'utf8') === text, `${name} is out of date: run extract.mjs`);
  }
  const index = built.files['index.ts'];
  for (const name of ['ValidationBlock', 'XoverBlock', 'MlfilterBlock', 'SourceRef', 'Estimate']) assert.match(index, new RegExp(`export interface ${name} \\{`));
  assert.match(index, /export type TextKey = string;/);
  assert.match(index, /export async function loadXover\(\): Promise<XoverBlock>/);
});

// --- failure modes --------------------------------------------------------------------------------------------------------

/** Copies the sources to a scratch tree, applies an edit to one of them and returns the extraction error. */
function failureAfter(file, edit) {
  const root = mkdtempSync(path.join(tmpdir(), 'results-sources-'));
  try {
    for (const source of Object.keys(built.lock.files)) {
      mkdirSync(path.dirname(path.join(root, source)), { recursive: true });
      cpSync(path.join(DEFAULT_REPO, source), path.join(root, source));
    }
    const target = path.join(root, file);
    if (edit === null) rmSync(target);
    else {
      const before = readFileSync(target, 'utf8');
      const after = edit(before);
      assert.notEqual(after, before, `the edit of ${file} changed nothing`);
      writeFileSync(target, after);
    }
    try {
      buildAll(root);
    } catch (err) {
      return err.message;
    }
    return null;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('the extractor fails with a clear message when a table disappears or changes shape', () => {
  assert.match(
    failureAfter('docs/MODEL-CARD.md', (s) => s.replace('| Measure | C99H1 | Real |', '| Measure | Model | Real |')),
    /^block 'validation': docs\/MODEL-CARD\.md: table with header \[Measure \| C99H1 \| Real\] not found under heading "3\.4 Frequencies, costs and impact"; the table is missing or changed shape \(found: \[Measure \| Model \| Real\]\)/,
  );
  assert.match(
    failureAfter('docs/VALIDATION-v1.0-6H.md', (s) => s.replace('## 2. Pre-registered claims (OOS)', '## 2. Claims')),
    /^block 'validation': docs\/VALIDATION-v1\.0-6H\.md: heading not found: \/\^2\\\. Pre-registered claims\//,
  );
  assert.match(
    failureAfter('docs/fase2/results/tab_pnl_completa.csv', (s) => s.replace('estrategia,familia,entorno', 'estrategia,grupo,entorno')),
    /^block 'xover': docs\/fase2\/results\/tab_pnl_completa\.csv: the table changed shape: expected columns \[estrategia, familia, entorno, /,
  );
  assert.match(
    failureAfter('docs/fase2/results/tab_pnl_completa.csv', (s) => s.replace(/\nM1,creadores,R1,retail,[^\n]*/, '')),
    /^block 'xover': docs\/fase2\/results\/tab_pnl_completa\.csv: rows: expected 616 items and found 615; the source changed shape/,
  );
  assert.match(
    failureAfter('docs/CALIBRATION.md', (s) => s.replace('| L3 C99H1 | 2 Oct 00Z, 336 h | 1 | 25/56 | 294.2 |\n', '')),
    /^block 'validation': docs\/CALIBRATION\.md: long runs: expected 5 items and found 4/,
  );
  assert.match(failureAfter('docs/fase2/datos/extra.json', null), /^block 'xover': source file missing: docs\/fase2\/datos\/extra\.json/);
});

test('the extractor fails when a Markdown figure stops agreeing with the CSV or JSON it repeats', () => {
  assert.match(
    failureAfter('docs/fase2/RESULTS.md', (s) => s.replace('| **H1** ρ(R2, R3) > 0,5 | 0,941 |', '| **H1** ρ(R2, R3) > 0,5 | 0,951 |')),
    /^block 'xover': cross-check failed: docs\/fase2\/RESULTS\.md shows 0\.951 for H1, the data say 0\.9411764705882353/,
  );
  assert.match(
    failureAfter('docs/fase2/RESULTS.md', (s) => s.replace('| **H3** ρ(R3sh2, R3) < 0,9', '| **H3** ρ(R3sh2, R3) < 0,9').replace('| 1,0 | **No confirmada** |\n| **H4**', '| 1,0 | **Confirmada** |\n| **H4**')),
    /^block 'xover': cross-check failed: docs\/fase2\/RESULTS\.md verdict of H3 is "Confirmada", the data say reject = false/,
  );
  assert.match(
    failureAfter('docs/fase2/mlfilter/README.md', (s) => s.replace('+6,0 [2,5; 10,2]', '+9,0 [2,5; 10,2]')),
    /^block 'mlfilter': cross-check failed: docs\/fase2\/mlfilter\/README\.md shows 9 for t1_T4_gap, the official table says 6\.03/,
  );
  assert.match(
    failureAfter('docs/fase2/datos/analysis.json', (s) => s.replace('"M1": 31964.502674918615', '"M1": 31000.5')),
    /^block 'xover': cross-check failed: cost term of M1 with vip9 \(analysis\.json against tab_pnl_completa\.csv\)/,
  );
  assert.match(
    failureAfter('docs/fase2/RESULTS.md', (s) => s.replace('| T4 | 903 | -75 | 998 | -19 | 0,1035 |', '| T4 | 903 | -75 | 998 | -19 | 0,2035 |')),
    /^block 'xover': cross-check failed: docs\/fase2\/RESULTS\.md shows 0,2035 for T4, the data say 0\.1035/,
  );
});

test('the extractor fails when a statement of the documents stops agreeing with the tables', () => {
  assert.match(
    failureAfter('docs/fase2/mlfilter/README.md', (s) => s.replace('t2_T5_x 44,7 % → 1,0 % → 0,2 %', 't2_T5_x 54,7 % → 1,0 % → 0,2 %')),
    /^block 'mlfilter': cross-check failed: docs\/fase2\/mlfilter\/README\.md shows 54\.7 % for the passive fill of t2_T5_x in R1, tab_accept\.csv says 44\.67/,
  );
  assert.match(
    failureAfter('docs/fase2/results/FIGURAS.md', (s) => s.replace('M1 en R1 (véase abajo) y M3a en R3', 'M1 en R1 (véase abajo) y M3b en R3')),
    /^block 'xover': docs\/fase2\/results\/FIGURAS\.md: positive means with the rebate: expected \[M1\/R1, M3b\/R3\] and found \[M1\/R1, M3a\/R3\]/,
  );
  assert.match(
    failureAfter('docs/fase2/RESULTS.md', (s) => s.replace('todas pierden, salvo T2, que no opera en R3 ni en sus sombras', 'todas pierden, salvo T6, que no opera en R3 ni en sus sombras')),
    /^block 'xover': cross-check failed: docs\/fase2\/RESULTS\.md says every headline strategy loses with VIP9 except T6 in R3 and its shadows; T2 has 0 in R3sh1/,
  );
  assert.match(
    failureAfter('docs/fase2/RESULTS.md', (s) => s.replace('sobre las 83 ventanas el término es 2 233 bp', 'sobre las 83 ventanas el término es 2 333 bp')),
    /^block 'xover': cross-check failed: docs\/fase2\/RESULTS\.md example of the tiny column/,
  );
  assert.match(
    failureAfter('docs/fase2/RESULTS.md', (s) => s.replace('aunque llena algo menos (32 060 frente a 35 788)', 'aunque llena algo menos (36 060 frente a 35 788)')),
    /^block 'xover': cross-check failed: docs\/fase2\/RESULTS\.md reading about finer grids against the annex table/,
  );
  assert.match(
    failureAfter('docs/CALIBRATION.md', (s) => s.replace('and 5 parameters sit on or next to a boundary', 'and 4 parameters sit on or next to a boundary')),
    /^block 'validation': cross-check failed: docs\/CALIBRATION\.md says 4 parameters sit on or next to a boundary, the table marks 5/,
  );
  assert.match(
    failureAfter('scripts/figures/data/passthrough.csv', (s) => s.replace('section 3.4.', 'section 4.4.')),
    /^block 'validation': scripts\/figures\/data\/passthrough\.csv: could not find the section of the model card the real series comes from/,
  );
});

test('the extractor fails when prose it reads figures from is reworded', () => {
  assert.match(
    failureAfter('docs/MODEL-CARD.md', (s) => s.replace('**18 of 21 criteria** within band', '**Most criteria** within band')),
    /^block 'validation': docs\/MODEL-CARD\.md: could not find the criteria count/,
  );
  assert.match(
    failureAfter('docs/CRITERIA-REVIEW.md', (s) => s.replace('| A4 | ✗ (1.67×; defect + model) |', '| A4 | fails (1.67×; defect + model) |')),
    /^block 'validation': docs\/CRITERIA-REVIEW\.md: could not find the mark of A4 for 1\.0 v1/,
  );
});

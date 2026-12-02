// Block 2: ranking crossover R1 / R2 / R3 (second part), from the published aggregates.
//
// CSV and JSON are read directly. The Markdown tables of RESULTS.md that repeat those figures (rounded, in the
// Spanish number convention) are parsed too and compared with them: a disagreement stops the extraction.

import { capture } from '../lib/markdown.mjs';
import { agrees, parseEstimate, parseInterval, parseNumber, parseQuantity, parseSlashList, roundTo } from '../lib/numbers.mjs';
import { t } from '../lib/schema.mjs';
import { csvRef, jsonRef, tableRef, textRef } from '../lib/sources.mjs';
import { ENVS5, ENVS7, FEES, mustAgree, mustCount, plain } from './common.mjs';

const DIR = 'docs/fase2';
const RESULTS = `${DIR}/RESULTS.md`;
const PREREG = `${DIR}/PREREG.md`;
const README = `${DIR}/README.md`;
const FIGURAS = `${DIR}/results/FIGURAS.md`;
const FIGURAS_HEADING = 'Figuras y tablas del capítulo de cruce de rankings';
/** Environments of the simulated market: a strategy that never trades there has exactly 0 in the three. */
const SIMULATED = ['R3sh1', 'R3sh2', 'R3'];
const ANALYSIS = `${DIR}/datos/analysis.json`;
const EXTRA = `${DIR}/datos/extra.json`;
const FROZEN = `${DIR}/datos/frozen.json`;
const PREREG_SHA = `${DIR}/prereg/PREREG.sha256`;
const tab = (name) => `${DIR}/results/${name}.csv`;

export const HEADLINE = ['M1', 'M2', 'M3a', 'M3b', 'M4', 'M5', 'T1a', 'T1b', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'P1a', 'P1b', 'P2'];
export const FULL = [...HEADLINE, 'M3a_1btc', 'T4_1btc', 'A0', 'A1', 'A2'];
const FAMILY = { creadores: 'makers', tomadoras: 'takers', 'dos patas': 'two_leg', anclas: 'anchors' };
const PAIRS10 = ['R1~R3', 'R2~R3', 'R3sh2~R3', 'R3sh1~R3', 'R1~R2', 'R2~R3sh2', 'R1~R3sh1', 'R3sh1~R3sh2', 'R2lo~R3', 'R2hi~R3'];
const EXEC = ['E1', 'E2', 'E3', 'E4', 'E5'];

function family(label, file) {
  const id = FAMILY[label];
  if (!id) throw new Error(`${file}: unknown strategy family "${label}"`);
  return id;
}

function sameList(what, a, b) {
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) {
    throw new Error(`${what}: expected [${b.join(', ')}] and found [${a.join(', ')}]`);
  }
}

const keysOf = (what, object, expected) => sameList(`${what}: keys`, Object.keys(object), expected);
const pair = (text) => {
  const [a, b] = text.split('~');
  return { a, b };
};
const est = (value, ci) => ({ value, ci95: ci ? [ci[0], ci[1]] : null });

/** Competition ranks (1 = highest mean P&L); ties share the best rank, in the published order. */
function ranksFromOrder(order, means) {
  const out = {};
  order.forEach((id, i) => {
    out[id] = i > 0 && means[id] === means[order[i - 1]] ? out[order[i - 1]] : i + 1;
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------

function buildMeta(sources) {
  const doc = sources.markdown(RESULTS);
  const intro = plain(doc.text(/^Resultados del estudio de cruce de rankings/));
  const jobs = capture(
    intro,
    /(\d[\d  ]*) trabajos: (\d+) sombras, (\d+) reproducciones reales, (\d[\d  ]*) sesiones R3 y (\d+) del anexo/u,
    RESULTS,
    'the size of the campaign',
  );
  const windows = capture(intro, /(\d+) ventanas de evaluación elegibles, más las (\d+) excluidas/, RESULTS, 'the evaluation windows');
  const days = capture(intro, /(\d+) días de bloque/, RESULTS, 'the block days');
  const sha = capture(intro, /sha256 (\w{64}), etiqueta prereg-freeze/, RESULTS, 'the hash of the pre-registration');
  const shaFile = sources.read(PREREG_SHA).trim().split(/\s+/)[0];
  if (shaFile !== sha[1]) throw new Error(`cross-check failed: the pre-registration hash of ${RESULTS} and ${PREREG_SHA} differ`);
  const boot = capture(plain(doc.text(/^2\. Concordancia de rankings/)), /B = (\d[\d  ]*), semilla (\d+)/u, RESULTS, 'the bootstrap settings');
  const frozen = sources.json(FROZEN);
  if (frozen.primary_fee !== 'vip9') throw new Error(`${FROZEN}: the primary fee table is no longer vip9`);
  const readme = plain(sources.markdown(README).text(/^Resumen de resultados/));
  capture(readme, /83 ventanas de 6 h \(16 oct [–-] 7 nov 2026\), 17 estrategias en el ranking titular, cuatro tablas de comisión/, README, 'the summary of the data');
  return {
    source: [textRef(RESULTS, null, 'header of the document'), textRef(README, 'Resumen de resultados'), jsonRef(FROZEN, 'primary_fee')],
    period: { from: '2026-10-16', to: '2026-11-07' },
    windows: Number(windows[1]),
    excludedWindows: Number(windows[2]),
    blockDays: Number(days[1]),
    windowHours: 6,
    headline: HEADLINE,
    full: FULL,
    fees: FEES,
    primaryFee: frozen.primary_fee,
    environments: ENVS7,
    bootstrap: { replicas: parseNumber(boot[1], 'es'), seed: Number(boot[2]), unit: 'day', paired: true },
    campaign: {
      jobs: parseNumber(jobs[1], 'es'),
      shadows: Number(jobs[2]),
      realReplays: Number(jobs[3]),
      r3Sessions: parseNumber(jobs[4], 'es'),
      annexSessions: Number(jobs[5]),
    },
    preregistrationSha256: sha[1],
    metricUnit: 'bp_clip_window',
    questionKey: 'xover.meta.question',
    metricKey: 'xover.meta.metric',
    summaryKey: 'xover.meta.summary',
    sealKey: 'xover.meta.seal',
  };
}

const FEE_HEADER = ['Tabla', 'Spot maker/taker', 'Perp maker/taker'];

function buildDefinitions(sources) {
  const prereg = sources.markdown(PREREG);
  const fees = prereg.table({ heading: /^2\.1 Comunes/, header: FEE_HEADER });
  mustCount(`${PREREG}: fee tables`, fees.cells, 4);
  const feeTables = fees.cells.map((cells, i) => {
    const id = cells[0].replace(/ \(principal\)$/, '');
    if (id !== FEES[i]) throw new Error(`${PREREG}: fee table ${i + 1} is "${cells[0]}", expected ${FEES[i]}`);
    const [spotMaker, spotTaker] = parseSlashList(cells[1], 'es');
    const [perpMaker, perpTaker] = parseSlashList(cells[2], 'es');
    return {
      id,
      primary: / \(principal\)$/.test(cells[0]),
      nameKey: `common.fee.${id}.name`,
      descriptionKey: `common.fee.${id}.description`,
      spotBp: { maker: spotMaker, taker: spotTaker },
      perpBp: { maker: perpMaker, taker: perpTaker },
      // Arithmetic on the published per-side fees ("derived"): entry plus exit on the spot leg.
      spotRoundTripBp: {
        takerTaker: roundTo(2 * spotTaker, 6),
        makerTaker: roundTo(spotMaker + spotTaker, 6),
        makerMaker: roundTo(2 * spotMaker, 6),
      },
    };
  });
  if (!feeTables[1].primary || feeTables.filter((f) => f.primary).length !== 1) throw new Error(`${PREREG}: vip9 is not the only primary fee table`);

  const frozen = sources.json(FROZEN);
  keysOf(`${FROZEN}: specs`, frozen.specs, FULL);
  const pnl = sources.csv(tab('tab_pnl_completa'), PNL_COLUMNS).rows;
  const familyOf = Object.fromEntries(pnl.map((r) => [r.estrategia, family(r.familia, tab('tab_pnl_completa'))]));
  const strategies = FULL.map((id) => {
    const { model: _path, ...params } = frozen.specs[id].params; // the artefact path of T6 is not part of the published results
    return {
      id,
      family: familyOf[id],
      set: HEADLINE.includes(id) ? 'headline' : /_1btc$/.test(id) ? 'size_replica' : 'anchor',
      clipBtc: typeof params.clip_lots === 'number' ? params.clip_lots / 1e5 : null,
      nameKey: `xover.strategy.${id}.name`,
      descriptionKey: `xover.strategy.${id}.description`,
      frozenParams: params,
    };
  });
  // Section 3 of the pre-registration must still describe the same entries.
  const s3 = plain(prereg.text(/^3\. Estrategias/));
  for (const id of ['M1', 'M2', 'M3a / M3b', 'M4', 'M5', 'T1a / T1b', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'P1a', 'P1b', 'P2', 'P0']) {
    if (!new RegExp(`- ${id.replace(/ \/ /, ' / ')} [–-] `).test(s3)) throw new Error(`${PREREG}: strategy ${id} is no longer described in section 3`);
  }
  capture(s3, /E1 TWAP, E2 POV 10 %, E3 Almgren[–-]Chriss \(κT = 2\), E4 TWAP ajustado por desequilibrio, E5 de golpe/, PREREG, 'the execution algorithms');
  capture(s3, /A0: no operar\. - A1: tomadora aleatoria.*- A2: compra y mantiene\./, PREREG, 'the anchors');

  const env = (id, market, rules, role) => ({ id, market, rules, role, nameKey: `common.env.${id}.name`, definitionKey: `common.env.${id}.definition` });
  return {
    source: [
      tableRef(PREREG, '2.1 Comunes', FEE_HEADER, 'fee tables, bp per side'),
      textRef(PREREG, '2. Entornos', 'definitions of R1, R2, R3 and R3-shadow'),
      textRef(PREREG, '3. Estrategias', 'one-line descriptions'),
      jsonRef(FROZEN, 'specs', 'frozen parameters of each entry'),
      csvRef(tab('tab_pnl_completa'), 'family of each entry'),
    ],
    environments: [
      env('R1', 'real', 'touch', 'main'),
      env('R2', 'real', 'queue_and_impact', 'main'),
      env('R2lo', 'real', 'queue_and_impact', 'impact_robustness'),
      env('R2hi', 'real', 'queue_and_impact', 'impact_robustness'),
      env('R3sh1', 'simulated', 'touch', 'shadow'),
      env('R3sh2', 'simulated', 'queue_and_impact', 'shadow'),
      env('R3', 'simulated', 'matching_engine', 'main'),
    ],
    commonRulesKey: 'xover.definitions.commonRules',
    perpLegKey: 'xover.definitions.perpLeg',
    families: ['makers', 'takers', 'two_leg', 'anchors'].map((id) => ({ id, nameKey: `common.family.${id}` })),
    strategies,
    execution: EXEC.map((id) => ({ id, nameKey: `xover.execution.${id}.name` })),
    exploratory: ['M2fa', 'P0', 'PING'].map((id) => ({ id, descriptionKey: `xover.exploratory.${id}` })),
    feeTables,
    feeUnit: 'bp',
    feesKey: 'xover.definitions.fees',
    impactR2: {
      Y: frozen.impact.Y,
      exponent: frozen.impact.delta,
      permanentShare: frozen.impact.phi,
      kernelWeightShort: frozen.impact.w,
      tau1S: roundTo(frozen.impact.tau1_s, 9),
      tau2S: frozen.impact.tau2_s,
      descriptionKey: 'xover.definitions.impactR2',
    },
    calibrated: {
      vpinP80: frozen.calibration.vpin_p80,
      kIBp: frozen.calibration.kI_bp,
      betaHy03s: frozen.calibration['hy_beta_0.3s'],
      betaHy1s: frozen.calibration.hy_beta_1s,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------

const PNL_COLUMNS = {
  estrategia: 'string',
  familia: 'string',
  entorno: 'string',
  comision: 'string',
  pnl_neta_bp_media: 'number',
  ic95_inf: 'number',
  ic95_sup: 'number',
  ventanas: 'int',
};

function buildPnl(sources) {
  const file = tab('tab_pnl_completa');
  const { rows } = sources.csv(file, PNL_COLUMNS);
  mustCount(`${file}: rows`, rows, FULL.length * ENVS7.length * FEES.length);
  const seen = new Set();
  const out = rows.map((r) => {
    if (!FULL.includes(r.estrategia) || !ENVS7.includes(r.entorno) || !FEES.includes(r.comision)) {
      throw new Error(`${file}: unexpected row ${r.estrategia}/${r.entorno}/${r.comision}`);
    }
    const id = `${r.estrategia}|${r.entorno}|${r.comision}`;
    if (seen.has(id)) throw new Error(`${file}: duplicated row ${id}`);
    seen.add(id);
    if (!(r.ic95_inf <= r.pnl_neta_bp_media && r.pnl_neta_bp_media <= r.ic95_sup)) throw new Error(`${file}: mean outside its interval in ${id}`);
    return {
      strategy: r.estrategia,
      family: family(r.familia, file),
      env: r.entorno,
      fee: r.comision,
      pnl: est(r.pnl_neta_bp_media, [r.ic95_inf, r.ic95_sup]),
      windows: r.ventanas,
    };
  });
  // The four-environment table of figure 4 must be a subset with the same figures.
  const fig4 = sources.csv(tab('tab_fig4_pnl_por_estrategia'), {
    estrategia: 'string',
    familia: 'string',
    entorno: 'string',
    comision: 'string',
    media_bp: 'number',
    ic95_inf: 'number',
    ic95_sup: 'number',
  }).rows;
  mustCount(`${tab('tab_fig4_pnl_por_estrategia')}: rows`, fig4, FULL.length * 4 * FEES.length);
  const byId = new Map(out.map((r) => [`${r.strategy}|${r.env}|${r.fee}`, r]));
  for (const r of fig4) {
    const full = byId.get(`${r.estrategia}|${r.entorno}|${r.comision}`);
    if (!full || full.pnl.value !== r.media_bp || full.pnl.ci95[0] !== r.ic95_inf || full.pnl.ci95[1] !== r.ic95_sup) {
      throw new Error(`cross-check failed: ${r.estrategia}/${r.entorno}/${r.comision} differs between the figure-4 table and the complete table`);
    }
  }
  // Caption of figure 4: which headline strategies have a positive mean with each fee table.
  const figureEnvs = ENVS7.filter((env) => fig4.some((r) => r.entorno === env));
  sameList(`${tab('tab_fig4_pnl_por_estrategia')}: environments`, figureEnvs, ['R1', 'R2', 'R3sh2', 'R3']);
  const caption = plain(sources.markdown(FIGURAS).text(FIGURAS_HEADING));
  const real = capture(
    caption,
    /Con retail y VIP9, ninguna estrategia titular gana en ningún entorno: todas pierden, salvo (\w+), que no opera en R3 ni en R3sh2 \(0 bp\)\./,
    FIGURAS,
    'the statement that no headline strategy wins with the real fee tables',
  );
  const rebate = capture(
    caption,
    /Con LP con rebate hay dos medias positivas: (\w+) en (\w+) \(véase abajo\) y (\w+) en (\w+) \((\S+) bp, IC (\[[^\]]+\]), indistinguible de cero\)\./u,
    FIGURAS,
    'the positive means with the rebate',
  );
  const headline = out.filter((r) => HEADLINE.includes(r.strategy));
  for (const r of headline.filter((x) => x.fee === 'retail' || x.fee === 'vip9')) {
    const inactive = r.strategy === real[1] && SIMULATED.includes(r.env);
    if (inactive ? r.pnl.value !== 0 : !(r.pnl.value < 0)) {
      throw new Error(`cross-check failed: ${FIGURAS} says every headline strategy loses with retail and VIP9 except ${real[1]} in the simulated market; ${r.strategy} has ${r.pnl.value} in ${r.env} with ${r.fee}`);
    }
  }
  const positive = headline.filter((r) => r.fee === 'lp_rebate' && r.pnl.value > 0).map((r) => ({ strategy: r.strategy, env: r.env, pnl: r.pnl, aboveZero: r.pnl.ci95[0] > 0 }));
  const inFigure = positive.filter((r) => figureEnvs.includes(r.env));
  sameList(`${FIGURAS}: positive means with the rebate`, inFigure.map((r) => `${r.strategy}/${r.env}`).sort(), [`${rebate[1]}/${rebate[2]}`, `${rebate[3]}/${rebate[4]}`].sort());
  const small = inFigure.find((r) => r.strategy === rebate[3] && r.env === rebate[4]);
  const shownCi = parseInterval(rebate[6], 'es');
  if (!agrees(parseNumber(rebate[5], 'es'), small.pnl.value, 1) || !agrees(shownCi[0], small.pnl.ci95[0], 1) || !agrees(shownCi[1], small.pnl.ci95[1], 1) || small.aboveZero) {
    throw new Error(`cross-check failed: ${FIGURAS} shows ${rebate[5]} ${rebate[6]} for ${rebate[3]} in ${rebate[4]} with the rebate, the table says ${small.pnl.value} [${small.pnl.ci95.join('; ')}]`);
  }
  return {
    source: [
      csvRef(file),
      csvRef(tab('tab_fig4_pnl_por_estrategia'), 'subset with four environments; checked equal'),
      textRef(FIGURAS, FIGURAS_HEADING, 'caption of figure 4: who wins with each fee table; checked against the table'),
    ],
    unit: 'bp_clip_window',
    ciMethodKey: 'xover.pnl.ciMethod',
    readingKey: 'xover.pnl.reading',
    rebateArtefactKey: 'xover.pnl.rebateArtefact',
    winners: {
      realFees: { fees: ['retail', 'vip9'], anyHeadlineWins: false, inactive: { strategy: real[1], envs: SIMULATED, pnlBp: 0 } },
      rebate: { fee: 'lp_rebate', figureEnvs, positiveMeans: inFigure, positiveMeansInOtherEnvs: positive.filter((r) => !figureEnvs.includes(r.env)) },
    },
    rows: out,
  };
}

const RANK_HEADER = ['Estrategia', 'R1', 'R2', 'R3sh2', 'R3', 'rango R1', 'rango R2', 'rango R3sh2', 'rango R3'];
const TERCILE_HEADER = ['Tercil', 'Estrategias', 'ρ(R2, R3)'];

function buildRankings(sources, pnl) {
  const extra = sources.json(EXTRA);
  keysOf(`${EXTRA}: rankings`, extra.rankings, FEES);
  const csvMean = new Map(pnl.rows.map((r) => [`${r.strategy}|${r.env}|${r.fee}`, r.pnl.value]));
  const rows = [];
  for (const fee of FEES) {
    keysOf(`${EXTRA}: rankings.${fee}`, extra.rankings[fee], ENVS7);
    for (const env of ENVS7) {
      const r = extra.rankings[fee][env];
      keysOf(`${EXTRA}: rankings.${fee}.${env}.mean_bp`, r.mean_bp, FULL);
      sameList(`${EXTRA}: rankings.${fee}.${env}.headline_order (as a set)`, [...r.headline_order].sort(), [...HEADLINE].sort());
      sameList(`${EXTRA}: rankings.${fee}.${env}.full_order (as a set)`, [...r.full_order].sort(), [...FULL].sort());
      for (const order of [r.headline_order, r.full_order]) {
        order.forEach((id, i) => {
          if (i > 0 && r.mean_bp[id] > r.mean_bp[order[i - 1]]) throw new Error(`${EXTRA}: rankings.${fee}.${env} is not sorted by mean P&L at ${id}`);
        });
      }
      for (const id of FULL) {
        const published = csvMean.get(`${id}|${env}|${fee}`);
        mustAgree(`mean P&L of ${id} in ${env} with ${fee} (extra.json against tab_pnl_completa.csv)`, r.mean_bp[id], published, 1e-5 * Math.abs(published) + 1e-6);
      }
      rows.push({
        fee,
        env,
        meanBp: r.mean_bp,
        headlineOrder: r.headline_order,
        fullOrder: r.full_order,
        headlineRank: ranksFromOrder(r.headline_order, r.mean_bp),
        fullRank: ranksFromOrder(r.full_order, r.mean_bp),
      });
    }
  }
  const vip9 = Object.fromEntries(rows.filter((r) => r.fee === 'vip9').map((r) => [r.env, r]));

  // Figure-1 table: headline ranks with VIP9.
  const fig1 = sources.csv(tab('tab_fig1_rangos'), { estrategia: 'string', familia: 'string', rango_R1: 'int', rango_R2: 'int', rango_R3sh2: 'int', rango_R3: 'int' }).rows;
  mustCount(`${tab('tab_fig1_rangos')}: rows`, fig1, HEADLINE.length);
  for (const r of fig1) {
    for (const env of ['R1', 'R2', 'R3sh2', 'R3']) {
      if (vip9[env].headlineRank[r.estrategia] !== r[`rango_${env}`]) {
        throw new Error(`cross-check failed: rank of ${r.estrategia} in ${env} differs between extra.json and tab_fig1_rangos.csv`);
      }
    }
  }
  // RESULTS section 3: the same table rounded, in the Spanish convention.
  const doc = sources.markdown(RESULTS);
  const md = doc.table({ heading: /^3\. Rankings/, header: RANK_HEADER });
  mustCount(`${RESULTS}: rows of the ranking table`, md.cells, HEADLINE.length);
  sameList(`${RESULTS}: order of the ranking table`, md.cells.map((c) => c[0]), vip9.R3.headlineOrder);
  for (const cells of md.cells) {
    ['R1', 'R2', 'R3sh2', 'R3'].forEach((env, k) => {
      const shown = parseNumber(cells[1 + k], 'es');
      if (!agrees(shown, vip9[env].meanBp[cells[0]], 0)) throw new Error(`cross-check failed: ${RESULTS} shows ${shown} for ${cells[0]} in ${env}`);
      if (Number(cells[5 + k]) !== vip9[env].headlineRank[cells[0]]) throw new Error(`cross-check failed: ${RESULTS} rank of ${cells[0]} in ${env}`);
    });
  }
  const text = plain(doc.text(/^3\. Rankings/));
  const full = capture(text, /Ranking completo de R3 con las 22 entradas \(descriptivo\): ([^.]+)\./, RESULTS, 'the complete R3 ranking');
  sameList(`${RESULTS}: complete R3 ranking`, full[1].split(/,\s*/), vip9.R3.fullOrder);
  const none = capture(
    text,
    /Ninguna estrategia titular gana con VIP9 en ningún entorno: todas pierden, salvo (\w+), que no opera en R3 ni en sus sombras \(0 bp\)\./,
    RESULTS,
    'the statement that no headline strategy wins with VIP9',
  );
  for (const r of rows.filter((x) => x.fee === 'vip9')) {
    for (const id of HEADLINE) {
      const inactive = id === none[1] && SIMULATED.includes(r.env);
      if (inactive ? r.meanBp[id] !== 0 : !(r.meanBp[id] < 0)) throw new Error(`cross-check failed: ${RESULTS} says every headline strategy loses with VIP9 except ${none[1]} in R3 and its shadows; ${id} has ${r.meanBp[id]} in ${r.env}`);
    }
  }
  return {
    source: [
      jsonRef(EXTRA, 'rankings.<fee>.<env>'),
      csvRef(tab('tab_fig1_rangos'), 'headline ranks with VIP9; checked equal'),
      tableRef(RESULTS, md.heading, RANK_HEADER, 'rounded copy; checked equal'),
    ],
    unit: 'bp_clip_window',
    rankRule: 'descending_mean_pnl',
    rows,
    headlineWithVip9: { anyWins: false, allLoseExcept: { strategy: none[1], envs: SIMULATED, meanBp: 0 } },
    readingKey: 'xover.rankings.reading',
    turnoverReadingKey: 'xover.rankings.turnoverReading',
    t2ReadingKey: 'xover.rankings.t2Reading',
  };
}

const RHO_HEADER = ['Comisión', 'Par', 'ρ Spearman [IC 95 %]', 'τ_b [IC 95 %]', 'Jaccard top-3'];

function buildConcordance(sources) {
  const extra = sources.json(EXTRA);
  const analysis = sources.json(ANALYSIS);
  keysOf(`${EXTRA}: rho_tau_ci`, extra.rho_tau_ci, FEES);
  const rows = [];
  for (const fee of FEES) {
    keysOf(`${EXTRA}: rho_tau_ci.${fee}`, extra.rho_tau_ci[fee], PAIRS10);
    for (const id of PAIRS10) {
      const r = extra.rho_tau_ci[fee][id];
      const point = analysis[fee].point[id] ?? null; // analysis.json has no R3sh1~R3
      if (point) {
        mustAgree(`Spearman of ${id} with ${fee} (analysis.json against extra.json)`, point.spearman, r.spearman, 1e-12);
        mustAgree(`Kendall of ${id} with ${fee} (analysis.json against extra.json)`, point.kendall, r.kendall_b, 1e-12);
      }
      rows.push({
        fee,
        pair: id,
        ...pair(id),
        spearman: est(r.spearman, r.spearman_ci95),
        kendallB: est(r.kendall_b, r.kendall_ci95),
        jaccardTop3: r.jaccard_top3,
        inversions: point ? point.inversions : null,
        rbo: point ? point.rbo : null,
      });
    }
  }
  const find = (fee, id) => rows.find((r) => r.fee === fee && r.pair === id);

  const fig6 = sources.csv(tab('tab_fig6_rho_por_comision'), {
    comision: 'string',
    par: 'string',
    spearman: 'number',
    spearman_ic95_inf: 'number',
    spearman_ic95_sup: 'number',
    kendall_b: 'number',
    kendall_ic95_inf: 'number',
    kendall_ic95_sup: 'number',
    jaccard_top3: 'number',
  }).rows;
  mustCount(`${tab('tab_fig6_rho_por_comision')}: rows`, fig6, 16);
  for (const r of fig6) {
    const row = find(r.comision, r.par);
    if (!row) throw new Error(`${tab('tab_fig6_rho_por_comision')}: unexpected row ${r.comision}/${r.par}`);
    const checks = [
      [r.spearman, row.spearman.value],
      [r.spearman_ic95_inf, row.spearman.ci95[0]],
      [r.spearman_ic95_sup, row.spearman.ci95[1]],
      [r.kendall_b, row.kendallB.value],
      [r.kendall_ic95_inf, row.kendallB.ci95[0]],
      [r.kendall_ic95_sup, row.kendallB.ci95[1]],
      [r.jaccard_top3, row.jaccardTop3],
    ];
    checks.forEach(([a, b]) => mustAgree(`${r.comision}/${r.par} (tab_fig6 against extra.json)`, a, b, 1e-6));
  }
  const doc = sources.markdown(RESULTS);
  const md = doc.table({ heading: /^2\. Concordancia de rankings/, header: RHO_HEADER });
  mustCount(`${RESULTS}: rows of the concordance table`, md.cells, 16);
  for (const cells of md.cells) {
    const row = find(cells[0], cells[1].replace(' vs ', '~'));
    if (!row) throw new Error(`${RESULTS}: unexpected row ${cells[0]}/${cells[1]} in the concordance table`);
    const rho = parseEstimate(cells[2], 'es');
    const tau = parseEstimate(cells[3], 'es');
    const shown = [
      [rho.value, row.spearman.value, 3],
      [rho.ci95[0], row.spearman.ci95[0], 3],
      [rho.ci95[1], row.spearman.ci95[1], 3],
      [tau.value, row.kendallB.value, 3],
      [tau.ci95[0], row.kendallB.ci95[0], 3],
      [tau.ci95[1], row.kendallB.ci95[1], 3],
      [parseNumber(cells[4], 'es'), row.jaccardTop3, 2],
    ];
    shown.forEach(([a, b, decimals]) => {
      if (!agrees(a, b, decimals)) throw new Error(`cross-check failed: ${RESULTS} shows ${a} for ${cells[0]}/${cells[1]}, the data say ${b}`);
    });
  }

  const boot = sources.csv(tab('tab_fig3_bootstrap_rho'), {
    par: 'string',
    rho_punto: 'number',
    p2_5: 'number',
    p25: 'number',
    p50: 'number',
    p75: 'number',
    p97_5: 'number',
    frac_le_0_5: 'number',
    frac_ge_0_9: 'number',
  }).rows;
  mustCount(`${tab('tab_fig3_bootstrap_rho')}: rows`, boot, 3);
  const bootstrap = boot.map((r) => {
    const row = find('vip9', r.par);
    if (!row) throw new Error(`${tab('tab_fig3_bootstrap_rho')}: unexpected pair ${r.par}`);
    mustAgree(`point ρ of ${r.par} (tab_fig3 against extra.json)`, r.rho_punto, row.spearman.value, 1e-6);
    mustAgree(`2.5 % quantile of ${r.par} (tab_fig3 against extra.json)`, r.p2_5, row.spearman.ci95[0], 1e-6);
    mustAgree(`97.5 % quantile of ${r.par} (tab_fig3 against extra.json)`, r.p97_5, row.spearman.ci95[1], 1e-6);
    return {
      pair: r.par,
      ...pair(r.par),
      point: r.rho_punto,
      p2_5: r.p2_5,
      p25: r.p25,
      p50: r.p50,
      p75: r.p75,
      p97_5: r.p97_5,
      fractionAtMost0_5: r.frac_le_0_5,
      fractionAtLeast0_9: r.frac_ge_0_9,
    };
  });
  return {
    source: [
      jsonRef(EXTRA, 'rho_tau_ci.<fee>.<pair>'),
      jsonRef(ANALYSIS, '<fee>.point.<pair>', 'inversions and rank-biased overlap'),
      csvRef(tab('tab_fig6_rho_por_comision'), 'four pairs with R3; checked equal'),
      tableRef(RESULTS, md.heading, RHO_HEADER, 'rounded copy; checked equal'),
      csvRef(tab('tab_fig3_bootstrap_rho'), 'bootstrap quantiles with VIP9'),
    ],
    unit: 'dimensionless',
    strategies: HEADLINE.length,
    descriptive: true,
    rows,
    bootstrap: { fee: 'vip9', replicas: 10000, thresholds: { h1: 0.5, h3: 0.9 }, rows: bootstrap, noteKey: 'xover.concordance.bootstrapNote' },
    readingKey: 'xover.concordance.reading',
    factorialKey: 'xover.concordance.factorial',
    impactRobustnessKey: 'xover.concordance.impactRobustness',
    zeroFeeKey: 'xover.concordance.zeroFee',
  };
}

const DECOMP_HEADER = [
  'Estrategia',
  'R3 − R1',
  'costes R2 − R1',
  'fidelidad R3sh2 − R2',
  'respuesta R3 − R3sh2',
  'RW p ajustado (Δ_end < 0)',
  'relevante',
  'R3 − R3sh2 tiny (20 v.)',
];
const DECOMP_COLUMNS = { costes_R2_R1: 'number', fidelidad_R3sh2_R2: 'number', respuesta_R3_R3sh2: 'number', total_R3_R1: 'number' };

function buildDecomposition(sources, pnl) {
  const analysis = sources.json(ANALYSIS);
  const extra = sources.json(EXTRA);
  keysOf(`${ANALYSIS}: fee tables`, analysis, ['vip9', 'retail', 'lp_rebate', 'zero']);
  const rw = analysis.vip9.confirmatory.romano_wolf_Dend;
  for (const key of ['t', 'mean', 'p_adj', 'reject', 'relevant', 'margin_bp']) mustCount(`${ANALYSIS}: romano_wolf_Dend.${key}`, rw[key], HEADLINE.length);
  keysOf(`${EXTRA}: r3_tiny`, extra.r3_tiny, HEADLINE);
  const mean = new Map(pnl.rows.map((r) => [`${r.strategy}|${r.env}|${r.fee}`, r.pnl.value]));
  const familyOf = Object.fromEntries(pnl.rows.map((r) => [r.strategy, r.family]));

  const rows = [];
  for (const fee of FEES) {
    const d = analysis[fee].decomposition;
    keysOf(`${ANALYSIS}: ${fee}.decomposition`, d, ['cost', 'fidelity', 'endogenous', 'total']);
    for (const part of ['cost', 'fidelity', 'endogenous', 'total']) keysOf(`${ANALYSIS}: ${fee}.decomposition.${part}`, d[part], FULL);
    for (const id of FULL) {
      const m = (env) => mean.get(`${id}|${env}|${fee}`);
      // The three terms are differences of the published means; the CSV keeps six significant digits.
      const tol = (a, b) => 1.1e-5 * (Math.abs(a) + Math.abs(b)) + 1e-6;
      mustAgree(`cost term of ${id} with ${fee} (analysis.json against tab_pnl_completa.csv)`, d.cost[id], m('R2') - m('R1'), tol(m('R2'), m('R1')));
      mustAgree(`fidelity term of ${id} with ${fee}`, d.fidelity[id], m('R3sh2') - m('R2'), tol(m('R3sh2'), m('R2')));
      mustAgree(`response term of ${id} with ${fee}`, d.endogenous[id], m('R3') - m('R3sh2'), tol(m('R3'), m('R3sh2')));
      mustAgree(`total of ${id} with ${fee}`, d.total[id], m('R3') - m('R1'), tol(m('R3'), m('R1')));
      mustAgree(`identity R3 − R1 = costs + fidelity + response for ${id} with ${fee}`, d.total[id], d.cost[id] + d.fidelity[id] + d.endogenous[id], 1e-7 * (1 + Math.abs(d.total[id])));
      rows.push({
        fee,
        strategy: id,
        family: familyOf[id],
        headline: HEADLINE.includes(id),
        costs: d.cost[id],
        fidelity: d.fidelity[id],
        response: d.endogenous[id],
        total: d.total[id],
      });
    }
  }
  const find = (fee, id) => rows.find((r) => r.fee === fee && r.strategy === id);

  // Romano–Wolf arrays carry no names: they follow the headline order. The mean of each position must be the
  // response term of that strategy, which pins the order.
  const significance = HEADLINE.map((id, i) => {
    mustAgree(`romano_wolf_Dend.mean[${i}] against the response term of ${id}`, rw.mean[i], find('vip9', id).response, 1e-9 * (1 + Math.abs(rw.mean[i])));
    const tiny = extra.r3_tiny[id];
    return {
      strategy: id,
      responseBp: rw.mean[i],
      tStatistic: rw.t[i],
      pAdjusted: rw.p_adj[i],
      significantWorseInR3: rw.reject[i],
      relevant: rw.relevant[i],
      relevanceMarginBp: rw.margin_bp[i],
      tiny: { responseTinyBp: tiny.Dend_tiny_bp, responseNormalBp: tiny.Dend_normal_bp, sizeDependentBp: tiny.endogenous_est_bp, windows: tiny.n },
    };
  });

  for (const [name, feeList] of [['tab_fig2_descomposicion', ['vip9']], ['tab_fig10_descomposicion_por_familia', ['vip9', 'zero']]]) {
    const columns = name === 'tab_fig2_descomposicion' ? { estrategia: 'string', familia: 'string', ...DECOMP_COLUMNS } : { comision: 'string', familia: 'string', estrategia: 'string', ...DECOMP_COLUMNS };
    const csv = sources.csv(tab(name), columns).rows;
    mustCount(`${tab(name)}: rows`, csv, HEADLINE.length * feeList.length);
    for (const r of csv) {
      const row = find(r.comision ?? 'vip9', r.estrategia);
      if (!row || family(r.familia, tab(name)) !== row.family) throw new Error(`${tab(name)}: unexpected row ${r.estrategia}`);
      for (const [column, value] of [['costes_R2_R1', row.costs], ['fidelidad_R3sh2_R2', row.fidelity], ['respuesta_R3_R3sh2', row.response], ['total_R3_R1', row.total]]) {
        mustAgree(`${r.estrategia} ${column} (${name}.csv against analysis.json)`, r[column], value, 6e-6 * Math.abs(value) + 1e-9);
      }
    }
  }
  const doc = sources.markdown(RESULTS);
  const md = doc.table({ heading: /^4\. Descomposición/, header: DECOMP_HEADER });
  mustCount(`${RESULTS}: rows of the decomposition table`, md.cells, HEADLINE.length);
  sameList(`${RESULTS}: order of the decomposition table`, md.cells.map((c) => c[0]), HEADLINE);
  md.cells.forEach((cells, i) => {
    const row = find('vip9', cells[0]);
    const sig = significance[i];
    const shown = [
      [cells[1], row.total, 0],
      [cells[2], row.costs, 0],
      [cells[3], row.fidelity, 0],
      [cells[4], row.response, 0],
      [cells[5], sig.pAdjusted, 4],
      [cells[7], sig.tiny.responseTinyBp, 0],
    ];
    shown.forEach(([cell, value, decimals]) => {
      if (!agrees(parseNumber(cell, 'es'), value, decimals)) throw new Error(`cross-check failed: ${RESULTS} shows ${cell} for ${cells[0]}, the data say ${value}`);
    });
    if ((cells[6] === 'sí') !== sig.relevant || !/^(sí|no)$/.test(cells[6])) throw new Error(`cross-check failed: ${RESULTS} relevance of ${cells[0]}`);
  });
  const text = plain(doc.text(/^4\. Descomposición/));
  capture(text, /Margen de relevancia: 10 % de la media de \|R3sh2\|/, RESULTS, 'the relevance margin');
  capture(text, /con clip de 0,001 BTC, sobre las primeras 20 ventanas/, RESULTS, 'the definition of the tiny column');
  // The example of the reading: the tiny and the normal-size response over the windows of the tiny column, and the
  // term of the table, which is over every window.
  const example = capture(
    text,
    /por ejemplo, (\w+): ([\d\s]+) de ([\d\s]+) bp, ambos sobre las (\d+) ventanas de la columna «tiny»; sobre las (\d+) ventanas el término es ([\d\s]+) bp\)/u,
    RESULTS,
    'the example of the tiny column',
  );
  const exampleRow = significance.find((r) => r.strategy === example[1]);
  if (
    !exampleRow ||
    !agrees(parseNumber(example[2].trim(), 'es'), exampleRow.tiny.responseTinyBp, 0) ||
    !agrees(parseNumber(example[3].trim(), 'es'), exampleRow.tiny.responseNormalBp, 0) ||
    Number(example[4]) !== exampleRow.tiny.windows ||
    Number(example[5]) !== pnl.rows.find((r) => r.fee === 'vip9' && r.env === 'R3' && r.strategy === example[1]).windows ||
    !agrees(parseNumber(example[6].trim(), 'es'), exampleRow.responseBp, 0)
  ) {
    throw new Error(`cross-check failed: ${RESULTS} example of the tiny column (${example[0]}) against extra.json`);
  }

  return {
    source: [
      jsonRef(ANALYSIS, '<fee>.decomposition.{cost,fidelity,endogenous,total}'),
      csvRef(tab('tab_pnl_completa'), 'every term checked against the differences of the published means'),
      jsonRef(ANALYSIS, 'vip9.confirmatory.romano_wolf_Dend', 'arrays in headline order'),
      jsonRef(EXTRA, 'r3_tiny'),
      csvRef(tab('tab_fig2_descomposicion'), 'VIP9; checked equal'),
      csvRef(tab('tab_fig10_descomposicion_por_familia'), 'VIP9 and zero fee; checked equal'),
      tableRef(RESULTS, md.heading, DECOMP_HEADER, 'rounded copy; checked equal'),
    ],
    unit: 'bp_clip_window',
    identityKey: 'xover.decomposition.identity',
    terms: [
      { id: 'costs', formula: 'R2 − R1', nameKey: 'xover.decomposition.costs.name', readingKey: 'xover.decomposition.costs.reading' },
      { id: 'fidelity', formula: 'R3sh2 − R2', nameKey: 'xover.decomposition.fidelity.name', readingKey: 'xover.decomposition.fidelity.reading' },
      { id: 'response', formula: 'R3 − R3sh2', nameKey: 'xover.decomposition.response.name', readingKey: 'xover.decomposition.response.reading' },
    ],
    rows,
    significance: {
      fee: 'vip9',
      test: 'romano_wolf_stepdown_one_sided',
      alpha: 0.05,
      relevanceRuleKey: 'xover.decomposition.relevanceRule',
      tinyKey: 'xover.decomposition.tiny',
      tinyClipBtc: 0.001,
      tinyExample: {
        strategy: example[1],
        windows: exampleRow.tiny.windows,
        responseTinyBp: exampleRow.tiny.responseTinyBp,
        responseNormalBp: exampleRow.tiny.responseNormalBp,
        allWindows: Number(example[5]),
        responseAllWindowsBp: exampleRow.responseBp,
      },
      rows: significance,
    },
    seedDivergenceKey: 'xover.decomposition.seedDivergence',
  };
}

function buildTurnover(sources, rankings) {
  const extra = sources.json(EXTRA);
  const file = tab('tab_fig5_rotacion_vs_pnl');
  const csv = sources.csv(file, {
    estrategia: 'string',
    familia: 'string',
    log10_nocional_R3: 'number',
    log10_nocional_R2: 'number',
    pnl_R2_bp: 'number',
    pnl_R3_bp: 'number',
    residuo_rango_R2: 'number',
    residuo_rango_R3: 'number',
  }).rows;
  mustCount(`${file}: rows`, csv, HEADLINE.length);
  keysOf(`${EXTRA}: turnover.log_turnover_R3`, extra.turnover.log_turnover_R3, HEADLINE);
  const rows = csv.map((r) => {
    const ln = extra.turnover.log_turnover_R3[r.estrategia];
    mustAgree(`turnover of ${r.estrategia} (natural log in extra.json against log10 in tab_fig5)`, ln / Math.LN10, r.log10_nocional_R3, 1e-4);
    return {
      strategy: r.estrategia,
      family: family(r.familia, file),
      log10NotionalR3: r.log10_nocional_R3,
      log10NotionalR2: r.log10_nocional_R2,
      lnNotionalR3: ln,
      pnlR2Bp: r.pnl_R2_bp,
      pnlR3Bp: r.pnl_R3_bp,
      rankResidualR2: r.residuo_rango_R2,
      rankResidualR3: r.residuo_rango_R3,
    };
  });
  keysOf(`${EXTRA}: turnover.terciles`, extra.turnover.terciles, ['0', '1', '2']);
  const terciles = ['low', 'mid', 'high'].map((id, i) => ({
    id,
    nameKey: `xover.turnover.tercile.${id}`,
    members: extra.turnover.terciles[String(i)].members,
    spearmanR2R3: extra.turnover.terciles[String(i)].spearman_R2R3,
  }));
  const doc = sources.markdown(RESULTS);
  const md = doc.table({ heading: /^3\. Rankings/, header: TERCILE_HEADER });
  mustCount(`${RESULTS}: turnover terciles`, md.cells, 3);
  md.cells.forEach((cells, i) => {
    if (cells[0] !== ['Bajo', 'Medio', 'Alto'][i]) throw new Error(`${RESULTS}: tercile ${i + 1} is "${cells[0]}"`);
    sameList(`${RESULTS}: members of the ${terciles[i].id} tercile`, cells[1].split(/,\s*/), terciles[i].members);
    if (!agrees(parseNumber(cells[2], 'es'), terciles[i].spearmanR2R3, 2)) throw new Error(`cross-check failed: ${RESULTS} ρ of the ${terciles[i].id} tercile`);
  });
  const text = plain(doc.text(/^3\. Rankings/));
  const shown = capture(text, /log de la rotación \(nocional negociado\) y la PnL de R3 es (\S+)\. - El ρ\(R2, R3\) parcial respecto al log de la rotación es (\S+)\./, RESULTS, 'the turnover correlations');
  if (!agrees(parseNumber(shown[1], 'es'), extra.turnover.spearman_turnover_vs_R3, 3) || !agrees(parseNumber(shown[2], 'es'), extra.turnover.partial_spearman_R2R3_given_log_turnover, 3)) {
    throw new Error(`cross-check failed: ${RESULTS} turnover correlations against extra.json`);
  }
  void rankings;
  return {
    source: [csvRef(file), jsonRef(EXTRA, 'turnover'), tableRef(RESULTS, md.heading, TERCILE_HEADER, 'terciles; checked equal')],
    fee: 'vip9',
    definitionKey: 'xover.turnover.definition',
    spearmanTurnoverVsPnlR3: extra.turnover.spearman_turnover_vs_R3,
    partialSpearmanR2R3GivenTurnover: extra.turnover.partial_spearman_R2R3_given_log_turnover,
    rows,
    terciles,
    readingKey: 'xover.turnover.reading',
    postFreezeNoteKey: 'xover.turnover.postFreezeNote',
  };
}

const EXEC_HEADER = ['Entrada', 'R1', 'R2', 'R3sh1', 'R3sh2', 'R3'];

function buildExecution(sources) {
  const extra = sources.json(EXTRA);
  keysOf(`${EXTRA}: execution`, extra.execution, FEES);
  const doc = sources.markdown(RESULTS);
  const rows = [];
  const orders = [];
  for (const fee of FEES) {
    keysOf(`${EXTRA}: execution.${fee}`, extra.execution[fee], ['10BTC', '50BTC']);
    for (const size of [10, 50]) {
      const e = extra.execution[fee][`${size}BTC`];
      keysOf(`${EXTRA}: execution.${fee}.${size}BTC.is_bp_mean`, e.is_bp_mean, ENVS5);
      for (const env of ENVS5) {
        for (const entry of EXEC) {
          const key = `${entry}_${size}`;
          if (typeof e.is_bp_mean[env][key] !== 'number' || typeof e.filled_frac[env][key] !== 'number') throw new Error(`${EXTRA}: execution.${fee}.${size}BTC lacks ${env}/${key}`);
          rows.push({ fee, sizeBtc: size, env, entry, isBp: e.is_bp_mean[env][key], filledFraction: e.filled_frac[env][key] });
        }
        orders.push({ fee, sizeBtc: size, env, bestFirst: e.order_best_first[env].map((k) => k.replace(/_\d+$/, '')) });
      }
      keysOf(`${EXTRA}: execution.${fee}.${size}BTC.spearman`, e.spearman, ['R1~R3', 'R2~R3', 'R3sh2~R3']);
    }
  }
  const find = (fee, size, env, entry) => rows.find((r) => r.fee === fee && r.sizeBtc === size && r.env === env && r.entry === entry);
  const concordance = [];
  for (const fee of FEES) {
    for (const size of [10, 50]) {
      for (const [id, value] of Object.entries(extra.execution[fee][`${size}BTC`].spearman)) concordance.push({ fee, sizeBtc: size, pair: id, ...pair(id), spearman: value });
    }
  }

  const csv = sources.csv(tab('tab_fig7_ejecucion'), { entorno: 'string', entrada: 'string', btc: 'int', is_bp_vip9: 'number', fraccion_ejecutada: 'number' }).rows;
  mustCount(`${tab('tab_fig7_ejecucion')}: rows`, csv, 30);
  for (const r of csv) {
    const row = find('vip9', r.btc, r.entorno, r.entrada);
    if (!row) throw new Error(`${tab('tab_fig7_ejecucion')}: unexpected row ${r.entorno}/${r.entrada}/${r.btc}`);
    mustAgree(`IS of ${r.entrada} at ${r.btc} BTC in ${r.entorno} (tab_fig7 against extra.json)`, r.is_bp_vip9, row.isBp, 6e-6 * Math.abs(row.isBp));
    mustAgree(`filled fraction of ${r.entrada} at ${r.btc} BTC in ${r.entorno}`, r.fraccion_ejecutada, row.filledFraction, 1e-6);
  }
  for (const size of [10, 50]) {
    const md = doc.table({ heading: /^5\. Ranking de ejecución/, header: EXEC_HEADER, after: `**${size} BTC**` });
    mustCount(`${RESULTS}: rows of the ${size} BTC execution table`, md.cells, EXEC.length);
    for (const cells of md.cells) {
      ENVS5.forEach((env, k) => {
        const shown = parseNumber(cells[1 + k], 'es');
        const row = find('vip9', size, env, cells[0]);
        if (!row || !agrees(shown, row.isBp, 2)) throw new Error(`cross-check failed: ${RESULTS} shows ${shown} for ${cells[0]} at ${size} BTC in ${env}`);
      });
    }
  }
  const ref = sources.csv(tab('tab_fig7_referencia_raiz'), {
    Q_btc: 'number',
    impacto_raiz_bp: 'number',
    impacto_mas_comision_bp: 'number',
    Y: 'number',
    sigma_30min: 'number',
    V_30min_btc: 'number',
  }).rows;
  mustCount(`${tab('tab_fig7_referencia_raiz')}: rows`, ref, 12);
  const first = ref[0];
  if (ref.some((r) => r.Y !== first.Y || r.sigma_30min !== first.sigma_30min || r.V_30min_btc !== first.V_30min_btc)) {
    throw new Error(`${tab('tab_fig7_referencia_raiz')}: the reference parameters are not constant`);
  }
  return {
    source: [
      jsonRef(EXTRA, 'execution.<fee>.{10BTC,50BTC}', 'five environments'),
      csvRef(tab('tab_fig7_ejecucion'), 'VIP9, R1, R2 and R3; checked equal'),
      tableRef(RESULTS, '5. Ranking de ejecución (E1–E5, sesiones de 2 700 s, remanente valorado a T_s + 300 s)', EXEC_HEADER, 'rounded copies for 10 and 50 BTC; checked equal'),
      csvRef(tab('tab_fig7_referencia_raiz'), 'square-root reference'),
    ],
    unit: 'bp',
    lowerIsBetter: true,
    horizonMin: 30,
    sessionS: 2700,
    entries: EXEC,
    sizesBtc: [10, 50],
    rows,
    orders,
    concordanceWithR3: concordance,
    squareRootReference: {
      Y: first.Y,
      sigma30minBp: roundTo(first.sigma_30min * 1e4, 6),
      volume30minBtc: first.V_30min_btc,
      takerFeeBp: roundTo(first.impacto_mas_comision_bp - first.impacto_raiz_bp, 4),
      formulaKey: 'xover.execution.squareRootFormula',
      rows: ref.map((r) => ({ sizeBtc: r.Q_btc, impactBp: r.impacto_raiz_bp, impactPlusFeeBp: r.impacto_mas_comision_bp })),
    },
    definitionKey: 'xover.execution.definition',
    readingKey: 'xover.execution.reading',
  };
}

const ANNEX_HEADER = ['Estrategia', '1 ms', '10 ms', '50 ms', '100 ms (R3 principal)', 'fills 1 ms / 100 ms', 'min de pared 1 ms / 100 ms'];

function buildLatencyAnnex(sources) {
  const extra = sources.json(EXTRA);
  const file = tab('tab_fig8_anexo_latencia');
  const csv = sources.csv(file, {
    estrategia: 'string',
    familia: 'string',
    rejilla: 'string',
    pnl_neta_vip9_bp: 'number',
    pnl_bruta_bp: 'number',
    llenados: 'number',
    min_pared: 'number',
    ventanas: 'int',
  }).rows;
  mustCount(`${file}: rows`, csv, 20);
  const rows = csv.map((r) => {
    const grid = capture(r.rejilla, /^(\d+)ms$/, file, `a grid in "${r.rejilla}"`);
    const j = extra.annex.by_strategy[r.estrategia]?.[r.rejilla];
    if (!j) throw new Error(`${EXTRA}: annex.by_strategy lacks ${r.estrategia}/${r.rejilla}`);
    mustAgree(`annex net P&L of ${r.estrategia} at ${r.rejilla} (tab_fig8 against extra.json)`, r.pnl_neta_vip9_bp, j.net_bp_vip9_mean, 6e-6 * Math.abs(j.net_bp_vip9_mean));
    return {
      strategy: r.estrategia,
      family: family(r.familia, file),
      gridMs: Number(grid[1]),
      latencyMs: Number(grid[1]) === 100 ? 2 : 1,
      mainRun: Number(grid[1]) === 100,
      netBpVip9: r.pnl_neta_vip9_bp,
      grossBp: r.pnl_bruta_bp,
      fills: r.llenados,
      wallMinutes: r.min_pared,
      windows: r.ventanas,
    };
  });
  const find = (id, grid) => rows.find((r) => r.strategy === id && r.gridMs === grid);
  const doc = sources.markdown(RESULTS);
  const md = doc.table({ heading: /^6\. Anexo exploratorio/, header: ANNEX_HEADER });
  mustCount(`${RESULTS}: rows of the annex table`, md.cells, 5);
  for (const cells of md.cells) {
    [1, 10, 50, 100].forEach((grid, k) => {
      if (!agrees(parseNumber(cells[1 + k], 'es'), find(cells[0], grid).netBpVip9, 0)) throw new Error(`cross-check failed: ${RESULTS} annex P&L of ${cells[0]} at ${grid} ms`);
    });
    const fills = parseSlashList(cells[5], 'es');
    if (!agrees(fills[0], find(cells[0], 1).fills, 0) || !agrees(fills[1], find(cells[0], 100).fills, 0)) throw new Error(`cross-check failed: ${RESULTS} annex fills of ${cells[0]}`);
  }
  const text = plain(doc.text(/^6\. Anexo exploratorio/));
  capture(text, /Latencia constante de 1 ms por sentido\./, RESULTS, 'the annex latency');
  capture(text, /La columna de 100 ms es la corrida R3 principal, con 2 ms de latencia\./, RESULTS, 'the latency of the 100 ms column');
  // The reading about finer grids, against the table.
  const finer = capture(
    text,
    /A rejillas más finas, (\w+) y (\w+) operan más y pierden más\. (\w+) duplica sus llenados a 1 ms\. (\w+) también pierde más, aunque llena algo menos \(([\d\s]+) frente a ([\d\s]+)\)\./u,
    RESULTS,
    'the reading about finer grids',
  );
  const more = (id, field) => find(id, 1)[field] > find(id, 100)[field];
  const losesMore = (id) => find(id, 1).netBpVip9 < find(id, 100).netBpVip9;
  if (
    ![finer[1], finer[2]].every((id) => more(id, 'fills') && losesMore(id)) ||
    !(find(finer[3], 1).fills >= 2 * find(finer[3], 100).fills) ||
    !losesMore(finer[4]) ||
    more(finer[4], 'fills') ||
    !agrees(parseNumber(finer[5].trim(), 'es'), find(finer[4], 1).fills, 0) ||
    !agrees(parseNumber(finer[6].trim(), 'es'), find(finer[4], 100).fills, 0)
  ) {
    throw new Error(`cross-check failed: ${RESULTS} reading about finer grids against the annex table`);
  }
  mustCount(`${EXTRA}: annex.windows`, extra.annex.windows, 4);
  return {
    source: [csvRef(file), jsonRef(EXTRA, 'annex'), tableRef(RESULTS, md.heading, ANNEX_HEADER, 'rounded copy; checked equal')],
    exploratory: true,
    environment: 'R3',
    windows: extra.annex.windows,
    gridsMs: [1, 10, 50, 100],
    unit: 'bp_clip_window',
    rows,
    finerGrids: {
      tradeMoreAndLoseMore: [finer[1], finer[2]],
      loseMoreWithFewerFills: [{ strategy: finer[4], fillsAt1Ms: find(finer[4], 1).fills, fillsAt100Ms: find(finer[4], 100).fills }],
    },
    scopeKey: 'xover.latencyAnnex.scope',
    mixedComparisonKey: 'xover.latencyAnnex.mixedComparison',
    readingKey: 'xover.latencyAnnex.reading',
    costKey: 'xover.latencyAnnex.cost',
  };
}

function buildReliability(sources) {
  const analysis = sources.json(ANALYSIS);
  const file = tab('tab_fig11_fiabilidad');
  const csv = sources.csv(file, { tipo: 'string', periodo: 'string', entorno_o_par: 'string', rho_observado: 'number?', comision: 'string', valor: 'number' }).rows;
  mustCount(`${file}: rows`, csv, 36);
  const PERIOD = { piloto: 'pilot', evaluación: 'evaluation' };
  const reliability = [];
  const ceiling = [];
  for (const r of csv) {
    const period = PERIOD[r.periodo];
    if (!period) throw new Error(`${file}: unknown period "${r.periodo}"`);
    if (r.tipo === 'fiabilidad') {
      if (period === 'evaluation') {
        mustAgree(`reliability of ${r.entorno_o_par} with ${r.comision} (tab_fig11 against analysis.json)`, r.valor, analysis[r.comision].reliability[r.entorno_o_par].spearman_brown, 1e-6);
      }
      reliability.push({ period, env: r.entorno_o_par, fee: r.comision, spearmanBrown: r.valor });
    } else if (r.tipo === 'techo') {
      if (r.rho_observado === null) throw new Error(`${file}: ceiling row without observed ρ`);
      ceiling.push({ period, pair: r.entorno_o_par, ...pair(r.entorno_o_par), fee: r.comision, observedRho: r.rho_observado, ceiling: r.valor });
    } else throw new Error(`${file}: unknown row type "${r.tipo}"`);
  }
  mustCount(`${file}: reliability rows`, reliability, 24);
  mustCount(`${file}: ceiling rows`, ceiling, 12);
  const detail = [];
  for (const fee of FEES) {
    keysOf(`${ANALYSIS}: ${fee}.reliability`, analysis[fee].reliability, ['R1', 'R2', 'R3', 'R3sh2']);
    for (const [env, r] of Object.entries(analysis[fee].reliability)) {
      detail.push({ fee, env, halfCorrelation: r.r_half, spearmanBrown: r.spearman_brown, varianceReliability: r.rel_var, withinOverBetweenSd: r.sigma_w_over_sigma_b });
    }
  }
  const c = analysis.vip9.confirmatory;
  return {
    source: [csvRef(file), jsonRef(ANALYSIS, '<fee>.reliability'), jsonRef(ANALYSIS, 'vip9.confirmatory.{attenuation_ceiling,disattenuated,informative}')],
    unit: 'dimensionless',
    informativeThreshold: 0.7,
    pilot: { windows: 39, days: 10, environments: ['R1', 'R2'] },
    reliability,
    ceiling,
    detail,
    confirmatory: {
      fee: 'vip9',
      ceilingR2R3: c.attenuation_ceiling.R2R3,
      ceilingShadowR3: c.attenuation_ceiling.shR3,
      disattenuatedR2R3: c.disattenuated.rho_R2R3,
      disattenuatedShadowR3: c.disattenuated.rho_shR3,
      h1Informative: c.informative.H1,
      h3Informative: c.informative.H3,
    },
    definitionKey: 'xover.reliability.definition',
    readingKey: 'xover.reliability.reading',
  };
}

const DIAG_HEADER = ['Diagnóstico (mediana por ventana)', 'Cinta real', 'Simulación'];

function buildFidelity(sources) {
  const extra = sources.json(EXTRA);
  const frozen = sources.json(FROZEN);
  const file = tab('tab_fig9_fidelidad');
  const csv = sources.csv(file, { fuente: 'string', variable: 'string', mediana_entre_ventanas: 'number', p10: 'number?', p90: 'number?', ventanas: 'int' }).rows;
  mustCount(`${file}: rows`, csv, 28);
  const SOURCE = { 'real (R1)': ['real', 'R1'], 'simulado (R3)': ['simulated', 'R3'] };
  const quantiles = [];
  const defined = [];
  const active = [];
  for (const r of csv) {
    const q = /^(vpin|abs_ti5)_q(\d+)$/.exec(r.variable);
    const a = /^(T2|T6)_fraccion_ventanas_activas$/.exec(r.variable);
    if (q || r.variable === 'vpin_frac_defined') {
      const s = SOURCE[r.fuente];
      if (!s || r.p10 === null || r.p90 === null) throw new Error(`${file}: unexpected row ${r.fuente}/${r.variable}`);
      const stats = { medianAcrossWindows: r.mediana_entre_ventanas, p10AcrossWindows: r.p10, p90AcrossWindows: r.p90, windows: r.ventanas };
      if (q) quantiles.push({ market: s[0], env: s[1], study: q[1] === 'vpin' ? 'vpin' : 'abs_ti_5s', quantile: Number(q[2]), ...stats });
      else defined.push({ market: s[0], env: s[1], ...stats });
    } else if (a) {
      if (!ENVS5.includes(r.fuente)) throw new Error(`${file}: unexpected environment ${r.fuente}`);
      active.push({ strategy: a[1], env: r.fuente, fractionOfWindowsActive: r.mediana_entre_ventanas, windows: r.ventanas });
    } else throw new Error(`${file}: unknown variable "${r.variable}"`);
  }
  mustCount(`${file}: quantile rows`, quantiles, 16);
  mustCount(`${file}: definition rows`, defined, 2);
  mustCount(`${file}: activity rows`, active, 10);
  const q = (market, study, quantile) => quantiles.find((r) => r.market === market && r.study === study && r.quantile === quantile).medianAcrossWindows;
  mustAgree('median VPIN of the real tape (tab_fig9 against extra.json)', q('real', 'vpin', 50), extra.feat_diag.median_by_env.R1.vpin_q50, 1e-6);
  mustAgree('median VPIN of the simulation (tab_fig9 against extra.json)', q('simulated', 'vpin', 50), extra.feat_diag.median_by_env.R3.vpin_q50, 1e-6);

  const doc = sources.markdown(RESULTS);
  const md = doc.table({ heading: /^3\. Rankings/, header: DIAG_HEADER });
  mustCount(`${RESULTS}: rows of the T2 diagnostic table`, md.cells, 3);
  const expected = [
    ['VPIN, mediana', 'vpin', 50, 3],
    ['VPIN, cuantil 99', 'vpin', 99, 3],
    ['|TI_5s|, mediana', 'abs_ti_5s', 50, 2],
  ];
  md.cells.forEach((cells, i) => {
    const [label, study, quantile, decimals] = expected[i];
    if (cells[0] !== label) throw new Error(`${RESULTS}: row ${i + 1} of the T2 diagnostic table is "${cells[0]}"`);
    if (!agrees(parseNumber(cells[1], 'es'), q('real', study, quantile), decimals) || !agrees(parseNumber(cells[2], 'es'), q('simulated', study, quantile), decimals)) {
      throw new Error(`cross-check failed: ${RESULTS} T2 diagnostic "${label}"`);
    }
  });
  const text = plain(doc.text(/^3\. Rankings/));
  const thr = capture(text, /El umbral es VPIN > (\S+), así que en la simulación nunca se alcanza\./, RESULTS, 'the VPIN threshold of T2');
  const t2 = frozen.specs.T2.params;
  if (!agrees(parseNumber(thr[1], 'es'), t2.vpin_min, 3) || t2.vpin_min !== frozen.calibration.vpin_p80) throw new Error('cross-check failed: VPIN threshold of T2');
  return {
    source: [
      csvRef(file),
      jsonRef(EXTRA, 'feat_diag'),
      jsonRef(FROZEN, 'specs.T2.params', 'thresholds of T2'),
      tableRef(RESULTS, md.heading, DIAG_HEADER, 'rounded copy; checked equal'),
    ],
    samplingS: 1,
    quantiles,
    vpinDefinedFraction: defined,
    activeWindows: active,
    t2Thresholds: { vpinMin: t2.vpin_min, absTi5sMin: t2.ti_min, calibrationQuantile: 80 },
    vpinDefinition: { bucketBtc: 20, buckets: 50, definitionKey: 'xover.fidelity.vpinDefinition' },
    shadowVolumeLotsMedian: extra.feat_diag.shadow_volume_lots_median,
    readingKey: 'xover.fidelity.reading',
    notVolumeKey: 'xover.fidelity.notVolume',
  };
}

const VERDICT_HEADER = ['Hipótesis', 'Estadístico (punto)', 'IC 95 % bootstrap por días', 'p (Holm)', 'Veredicto'];
const TWOLEG_HEADER = ['Predicción', 'Punto', 'IC 95 %', 'p (Holm)', 'Veredicto'];

/** "< 10⁻⁴" means that no bootstrap replica contradicts the hypothesis: p = 0 with B = 10 000. */
function checkP(cell, p, what) {
  const shown = parseQuantity(cell, 'es');
  const ok = shown.qualifier === 'lt' ? p === 0 && Math.abs(shown.value - 1e-4) < 1e-12 : shown.qualifier === null && agrees(shown.value, p, 1);
  if (!ok) throw new Error(`cross-check failed: ${RESULTS} shows p "${cell}" for ${what}, the data say ${p}`);
}

function buildVerdicts(sources, rankings) {
  const analysis = sources.json(ANALYSIS);
  const c = analysis.vip9.confirmatory;
  const s = analysis.vip9.sens_no_T2_T6;
  const two = analysis.vip9.twoleg;
  const doc = sources.markdown(RESULTS);
  const heading = /^1\. Veredictos de las hipótesis confirmatorias/;
  const md = doc.table({ heading, header: VERDICT_HEADER });
  mustCount(`${RESULTS}: rows of the verdict table`, md.cells, 4);
  const text = plain(doc.text(heading));
  const alpha = capture(doc.section(heading).title, /α = (\S+)\)$/, RESULTS, 'the significance level');

  const stat = { H1: 'rho_R2R3', H2: 'rho_diff', H3: 'rho_shR3', H4: 'regret_minus_quarter_range' };
  const verdictOf = (cell, reject, id) => {
    if ((cell === 'Confirmada') !== reject || !/^(Confirmada|No confirmada)/.test(cell)) throw new Error(`cross-check failed: ${RESULTS} verdict of ${id} is "${cell}", the data say reject = ${reject}`);
    return reject ? 'confirmed' : 'not_confirmed';
  };
  const hyp = (set, id, cells) => {
    const key = stat[id];
    return {
      id,
      statementKey: `xover.hypothesis.${id}.statement`,
      noteKey: `xover.hypothesis.${id}.note`,
      statistic: key,
      estimate: est(set.point[key], set.ci95[key]),
      unit: id === 'H4' ? 'bp_clip_window' : 'dimensionless',
      nullBound: { H1: 0.5, H2: 0, H3: 0.9, H4: 0 }[id],
      alternative: id === 'H3' ? 'less' : 'greater',
      p: set.p[id],
      pHolm: set.p_holm[id],
      pBelow: set.p_holm[id] === 0 ? 1 / set.B : null,
      reject: set.reject[id],
      verdict: cells ? verdictOf(cells[4].replace(/\.$/, ''), set.reject[id], id) : set.reject[id] ? 'confirmed' : 'not_confirmed',
      informative: id === 'H1' ? set.informative.H1 : id === 'H3' ? set.informative.H3 : null,
    };
  };
  const hypotheses = md.cells.map((cells, i) => {
    const id = `H${i + 1}`;
    if (!cells[0].startsWith(`${id} `)) throw new Error(`${RESULTS}: row ${i + 1} of the verdict table is "${cells[0]}"`);
    const h = hyp(c, id, cells);
    checkP(cells[3], h.pHolm, id);
    return h;
  });
  // Points and intervals as published in the table.
  const shownH1 = [parseNumber(md.cells[0][1], 'es'), ...parseInterval(md.cells[0][2], 'es')];
  const shownH2 = [parseNumber(md.cells[1][1], 'es'), ...parseInterval(md.cells[1][2], 'es')];
  [[shownH1, hypotheses[0]], [shownH2, hypotheses[1]]].forEach(([shown, h]) => {
    [h.estimate.value, ...h.estimate.ci95].forEach((value, k) => {
      if (!agrees(shown[k], value, 3)) throw new Error(`cross-check failed: ${RESULTS} shows ${shown[k]} for ${h.id}, the data say ${value}`);
    });
  });
  const h3 = capture(md.cells[2][1], /^ρ = (\S+); Δ_end\(P2\) = (\S+) bp$/u, RESULTS, 'the H3 statistic');
  const h3ci = parseInterval(md.cells[2][2].replace(/^ρ: /, ''), 'es');
  const rw = c.romano_wolf_Dend;
  const p2 = HEADLINE.indexOf('P2');
  if (!agrees(parseNumber(h3[1], 'es'), c.point.rho_shR3, 3) || !agrees(parseNumber(h3[2], 'es'), rw.mean[p2], 0) || !agrees(h3ci[0], c.ci95.rho_shR3[0], 3) || !agrees(h3ci[1], c.ci95.rho_shR3[1], 3)) {
    throw new Error(`cross-check failed: ${RESULTS} H3 row against analysis.json`);
  }
  const h4 = parseQuantity(md.cells[3][1], 'es');
  const h4ci = parseInterval(md.cells[3][2], 'es');
  if (!agrees(h4.value, c.point.regret_minus_quarter_range, 0) || !agrees(h4ci[0], c.ci95.regret_minus_quarter_range[0], 0) || !agrees(h4ci[1], c.ci95.regret_minus_quarter_range[1], 0)) {
    throw new Error(`cross-check failed: ${RESULTS} H4 row against analysis.json`);
  }
  const fisher = capture(text, /El IC poblacional de Fisher, que generaliza a otros conjuntos de estrategias, es (\[[^\]]+\])/, RESULTS, 'the Fisher interval');
  const fisherShown = parseInterval(fisher[1], 'es');
  if (!agrees(fisherShown[0], c.fisher_ci_rho_R2R3[0], 3) || !agrees(fisherShown[1], c.fisher_ci_rho_R2R3[1], 3)) throw new Error(`cross-check failed: ${RESULTS} Fisher interval`);
  const regret = capture(text, /la estrategia que elige R1, (\w+), es la tercera de R3\. Su regret es de (\d+) bp sobre un rango de ([\d  ]+) bp/u, RESULTS, 'the H4 detail');
  const margin = capture(text, /por encima del margen de (\d+) bp/, RESULTS, 'the relevance margin of P2');
  if (!agrees(Number(margin[1]), rw.margin_bp[p2], 0)) throw new Error(`cross-check failed: ${RESULTS} relevance margin of P2`);
  const regretBp = parseNumber(regret[2], 'es');
  const rangeBp = parseNumber(regret[3], 'es');
  mustAgree('H4: regret − 25 % of the range against the published point', regretBp - 0.25 * rangeBp, c.point.regret_minus_quarter_range, 1);

  const md2 = doc.table({ heading, header: TWOLEG_HEADER });
  mustCount(`${RESULTS}: rows of the two-leg table`, md2.cells, 3);
  // D2 is evaluated as stated ("P2 moves up"): the column gives the places gained, rank in R2 minus rank in R3.
  capture(
    text,
    /Nota sobre D2: el PREREG \(§6\.1\) la escribe como rango\(P2, R3\) − rango\(P2, R2\) > 0\. Con el puesto 1 como el mejor, esa diferencia positiva significaría que P2 baja, lo contrario del enunciado «P2 sube»\. Se evalúa el enunciado: la columna da los puestos ganados \(negativo = baja\)\. El PREREG no se modifica\./u,
    RESULTS,
    'the note on the sign of D2',
  );
  const rankOfP2 = (env) => rankings.rows.find((r) => r.fee === 'vip9' && r.env === env).headlineRank.P2;
  const d2 = { statistic: 'places_gained', rankInR2: rankOfP2('R2'), rankInR3: rankOfP2('R3'), preregisteredFormulaHasOppositeSign: true };
  if (d2.rankInR2 - d2.rankInR3 !== two.point.D2) throw new Error(`cross-check failed: D2 is ${two.point.D2}, the ranks of P2 are ${d2.rankInR2} in R2 and ${d2.rankInR3} in R3`);
  const twoLeg = md2.cells.map((cells, i) => {
    const id = `D${i + 1}`;
    if (!cells[0].startsWith(`${id} `)) throw new Error(`${RESULTS}: row ${i + 1} of the two-leg table is "${cells[0]}"`);
    const shown = parseNumber(cells[1].replace(/ (puestos|bp)$/, ''), 'es');
    const ci = parseInterval(cells[2], 'es');
    const decimals = id === 'D1' ? 3 : 0;
    if (!agrees(shown, two.point[id], decimals) || !agrees(ci[0], two.ci95[id][0], decimals) || !agrees(ci[1], two.ci95[id][1], decimals)) {
      throw new Error(`cross-check failed: ${RESULTS} ${id} against analysis.json`);
    }
    checkP(cells[3], two.p_holm[id], id);
    if (!/^No confirmada/.test(cells[4]) || two.reject[id]) throw new Error(`cross-check failed: ${RESULTS} verdict of ${id}`);
    return {
      id,
      statementKey: `xover.prediction.${id}.statement`,
      noteKey: `xover.prediction.${id}.note`,
      estimate: est(two.point[id], two.ci95[id]),
      unit: { D1: 'dimensionless', D2: 'places', D3: 'bp_clip_window' }[id],
      ranks: id === 'D2' ? d2 : null,
      p: two.p[id],
      pHolm: two.p_holm[id],
      reject: two.reject[id],
      verdict: 'not_confirmed',
    };
  });

  const sens = doc.list(heading, { after: /^\*\*Sensibilidad exploratoria sin T2 ni T6\*\*/ });
  mustCount(`${RESULTS}: items of the sensitivity without T2 and T6`, sens, 4);
  const sensShown = [
    [/^ρ\(R2, R3\) = /, 'rho_R2R3'],
    [/^Δρ = /, 'rho_diff'],
    [/^ρ\(R3sh2, R3\) = /, 'rho_shR3'],
  ];
  sensShown.forEach(([start, key], i) => {
    if (!start.test(sens[i].text)) throw new Error(`${RESULTS}: item ${i + 1} of the sensitivity changed`);
    const e = parseEstimate(sens[i].text.replace(start, '').replace(/\.$/, ''), 'es');
    if (!agrees(e.value, s.point[key], 3) || !agrees(e.ci95[0], s.ci95[key][0], 3) || !agrees(e.ci95[1], s.ci95[key][1], 3)) {
      throw new Error(`cross-check failed: ${RESULTS} sensitivity ${key} against analysis.json`);
    }
  });
  capture(sens[3].text, /Los veredictos son los mismos: H1 y H2 se confirman, H3 y H4 no\./, RESULTS, 'the verdicts of the sensitivity');

  return {
    source: [
      jsonRef(ANALYSIS, 'vip9.confirmatory'),
      jsonRef(ANALYSIS, 'vip9.twoleg'),
      jsonRef(ANALYSIS, 'vip9.sens_no_T2_T6'),
      tableRef(RESULTS, md.heading, VERDICT_HEADER, 'verdicts and rounded figures; checked equal'),
      tableRef(RESULTS, md.heading, TWOLEG_HEADER, 'verdicts and rounded figures; checked equal'),
    ],
    fee: 'vip9',
    alpha: parseNumber(alpha[1], 'es'),
    correction: 'holm',
    strategies: c.S,
    windows: c.W,
    days: c.days,
    bootstrapReplicas: c.B,
    hypotheses,
    h1: { fisherCi95: c.fisher_ci_rho_R2R3, fisherKey: 'xover.hypothesis.H1.fisher' },
    h3: { pRho: c.H3_parts.p_rho, pRomanoWolfMin: c.H3_parts.p_rw_min, strategy: 'P2', responseBp: rw.mean[p2], relevanceMarginBp: rw.margin_bp[p2] },
    h4: { chosenByR1: regret[1], rankInR3: 3, regretBp, rangeR3Bp: rangeBp },
    verdictLabelKeys: { confirmed: 'common.verdict.confirmed', not_confirmed: 'common.verdict.not_confirmed' },
    informativeKey: 'xover.hypothesis.informative',
    pValueKey: 'xover.hypothesis.pValue',
    twoLeg,
    twoLegKey: 'xover.prediction.reading',
    sensitivityWithoutT2T6: {
      strategies: s.S,
      exploratory: true,
      hypotheses: ['H1', 'H2', 'H3', 'H4'].map((id) => {
        const { statementKey: _s, noteKey: _n, ...rest } = hyp(s, id, null);
        return rest;
      }),
      sameVerdicts: ['H1', 'H2', 'H3', 'H4'].every((id) => s.reject[id] === c.reject[id]),
      textKey: 'xover.hypothesis.sensitivity',
    },
  };
}

const M2FA_HEADER = ['Variante', 'R2', 'R3'];

function buildExploratory(sources) {
  const extra = sources.json(EXTRA);
  keysOf(`${EXTRA}: m2fa`, extra.m2fa, FEES.map((fee) => `M2fa[${fee}]`));
  const m2fa = [];
  for (const fee of FEES) {
    const m = extra.m2fa[`M2fa[${fee}]`];
    for (const env of ['R1', 'R2', 'R3sh2', 'R3']) m2fa.push({ fee, env, m2faBp: m[env], m2SameFeeBp: m.M2_same_fee[env] });
  }
  const doc = sources.markdown(RESULTS);
  const heading = /^7\. Otros resultados exploratorios/;
  const md = doc.table({ heading, header: M2FA_HEADER });
  mustCount(`${RESULTS}: rows of the M2fa table`, md.cells, 4);
  md.cells.forEach((cells, i) => {
    if (cells[0] !== FEES[i]) throw new Error(`${RESULTS}: row ${i + 1} of the M2fa table is "${cells[0]}"`);
    ['R2', 'R3'].forEach((env, k) => {
      const row = m2fa.find((r) => r.fee === FEES[i] && r.env === env);
      const m = capture(cells[1 + k], /^(.+?) \((.+)\)$/u, RESULTS, `the M2fa cell "${cells[1 + k]}"`);
      const same = m[2] === '= M2' ? row.m2faBp : parseNumber(m[2], 'es');
      if (!agrees(parseNumber(m[1], 'es'), row.m2faBp, 0) || !agrees(same, row.m2SameFeeBp, 0)) throw new Error(`cross-check failed: ${RESULTS} M2fa ${FEES[i]} in ${env}`);
    });
  });
  const text = plain(doc.text(heading));
  const p0 = capture(text, /Media de \+(\S+) USDT brutos\./, RESULTS, 'the P0 mean');
  if (!agrees(parseNumber(p0[1], 'es'), extra.p0.mean_perp_gross_usdt, 2) || extra.p0.identical_all_windows !== true) throw new Error(`cross-check failed: ${RESULTS} P0 control`);

  const sensitivity = Object.entries(extra.p_sensitivity).map(([key, value]) => {
    const [strategy, rest] = key.split('~');
    const params = Object.fromEntries(rest.split(',').map((kv) => {
      const [name, v] = kv.split('=');
      return [name, Number(v)];
    }));
    keysOf(`${EXTRA}: p_sensitivity.${key}`, value, ['R1', 'R2', 'R3sh2']);
    return { strategy, variant: rest, params, meanBp: value };
  });
  mustCount(`${EXTRA}: p_sensitivity`, sensitivity, 13);

  const div = extra.divergence;
  const divergence = Object.entries(div).map(([id, d]) => ({
    entry: id,
    windows: d.n,
    fractionDiverged: d.frac_diverged,
    meanAbsMidDiffBpMedian: {
      all: d.mean_abs_mid_diff_bp_all_median ?? null,
      at1s: d.mean_abs_mid_diff_bp_1s_median ?? null,
      at10s: d.mean_abs_mid_diff_bp_10s_median ?? null,
      at60s: d.mean_abs_mid_diff_bp_60s_median ?? null,
      at600s: d.mean_abs_mid_diff_bp_600s_median ?? null,
      at3600s: d.mean_abs_mid_diff_bp_3600s_median ?? null,
    },
  }));
  mustCount(`${EXTRA}: divergence`, divergence, 20);
  return {
    source: [jsonRef(EXTRA, 'm2fa'), jsonRef(EXTRA, 'p_sensitivity'), jsonRef(EXTRA, 'p0'), jsonRef(EXTRA, 'divergence'), tableRef(RESULTS, md.heading, M2FA_HEADER, 'rounded copy; checked equal')],
    unit: 'bp_clip_window',
    m2fa: { rows: m2fa, definitionKey: 'xover.exploratory.M2fa', readingKey: 'xover.m2fa.reading' },
    twoLegSensitivity: { environments: ['R1', 'R2', 'R3sh2'], rows: sensitivity, readingKey: 'xover.twoLegSensitivity.reading' },
    p0: { identicalInAllWindows: extra.p0.identical_all_windows, meanPerpGrossUsdt: extra.p0.mean_perp_gross_usdt, readingKey: 'xover.p0.reading' },
    seedDivergence: { rows: divergence, readingKey: 'xover.decomposition.seedDivergence' },
  };
}

function buildClosing(sources) {
  const doc = sources.markdown(RESULTS);
  const deviations = doc.list(/^8\. Desviaciones y advertencias/);
  mustCount(`${RESULTS}: deviations`, deviations, 7);
  const conclusions = doc.list(/^9\. Conclusiones principales/);
  mustCount(`${RESULTS}: conclusions`, conclusions, 3);
  const points = [4, 5, 3];
  conclusions.forEach((c, i) => mustCount(`${RESULTS}: points of conclusion ${i + 1}`, c.children, points[i]));
  const readme = sources.markdown(README);
  const findings = readme.list(/^Resumen de resultados/);
  mustCount(`${README}: items of the summary`, findings, 5);
  return {
    deviations: {
      source: [textRef(RESULTS, '8. Desviaciones y advertencias (señaladas explícitamente)')],
      items: deviations.map((_, i) => ({ id: i + 1, textKey: `xover.deviation.${i + 1}` })),
    },
    conclusions: {
      source: [textRef(RESULTS, '9. Conclusiones principales'), textRef(README, 'Resumen de resultados', 'main findings')],
      items: conclusions.map((c, i) => ({
        id: i + 1,
        titleKey: `xover.conclusion.${i + 1}.title`,
        pointKeys: c.children.map((_, k) => `xover.conclusion.${i + 1}.point.${k + 1}`),
      })),
      findingKeys: [1, 2, 3].map((i) => `xover.finding.${i}`),
      profitabilityKey: 'xover.finding.profitability',
    },
  };
}

export function buildXover(sources) {
  const pnl = buildPnl(sources);
  const rankings = buildRankings(sources, pnl);
  const closing = buildClosing(sources);
  return {
    schema: 'marketlab-results/xover/1',
    meta: buildMeta(sources),
    definitions: buildDefinitions(sources),
    verdicts: buildVerdicts(sources, rankings),
    rankings,
    concordance: buildConcordance(sources),
    decomposition: buildDecomposition(sources, pnl),
    pnl,
    turnover: buildTurnover(sources, rankings),
    execution: buildExecution(sources),
    latencyAnnex: buildLatencyAnnex(sources),
    reliability: buildReliability(sources),
    fidelity: buildFidelity(sources),
    exploratory: buildExploratory(sources),
    deviations: closing.deviations,
    conclusions: closing.conclusions,
  };
}

// ---------------------------------------------------------------------------------------------------------------------

const src = t.arr(t.ref('SourceRef'));
const E = t.ref('Estimate');
const fee = t.ref('FeeId');
const env = t.ref('EnvId');
const positiveMean = t.obj({ strategy: t.str, env, pnl: t.ref('Estimate'), aboveZero: t.bool });
const fam = t.lit('makers', 'takers', 'two_leg', 'anchors');
const hypothesisFields = {
  id: t.lit('H1', 'H2', 'H3', 'H4'),
  statistic: t.str,
  estimate: E,
  unit: t.ref('UnitId'),
  nullBound: t.num,
  alternative: t.lit('greater', 'less'),
  p: t.num,
  pHolm: t.num,
  pBelow: t.nullable(t.num),
  reject: t.bool,
  verdict: t.lit('confirmed', 'not_confirmed'),
  informative: t.nullable(t.bool),
};

export const xoverDefs = {
  StrategyFamily: { type: fam, doc: 'Family of a strategy of the crossover study.' },
  XoverPnlRow: {
    doc: 'Mean net P&L of one entry in one environment with one fee table, with its day-bootstrap interval.',
    type: t.obj({ strategy: t.str, family: t.ref('StrategyFamily'), env, fee, pnl: E, windows: t.int }),
  },
  XoverRankingRow: {
    doc: 'Ranking of the 17 headline and the 22 complete entries for one fee table and environment.',
    type: t.obj({
      fee,
      env,
      meanBp: t.rec(t.num),
      headlineOrder: t.arr(t.str),
      fullOrder: t.arr(t.str),
      headlineRank: t.rec(t.int),
      fullRank: t.rec(t.int),
    }),
  },
  XoverConcordanceRow: {
    doc: 'Agreement between the rankings of two environments for one fee table.',
    type: t.obj({
      fee,
      pair: t.str,
      a: t.str,
      b: t.str,
      spearman: E,
      kendallB: E,
      jaccardTop3: t.num,
      inversions: t.nullable(t.int),
      rbo: t.nullable(t.num),
    }),
  },
  XoverDecompositionRow: {
    doc: 'R3 − R1 = costs + fidelity + response for one entry and fee table.',
    type: t.obj({ fee, strategy: t.str, family: t.ref('StrategyFamily'), headline: t.bool, costs: t.num, fidelity: t.num, response: t.num, total: t.num }),
  },
  XoverHypothesis: {
    doc: 'A confirmatory hypothesis with its statistic, interval, p-value and verdict.',
    type: t.obj({ ...hypothesisFields, statementKey: t.key, noteKey: t.key }),
  },
  XoverBlock: {
    doc: 'Ranking crossover R1 / R2 / R3 of the second part.',
    type: t.obj({
      schema: t.lit('marketlab-results/xover/1'),
      meta: t.obj({
        source: src,
        period: t.obj({ from: t.str, to: t.str }),
        windows: t.int,
        excludedWindows: t.int,
        blockDays: t.int,
        windowHours: t.int,
        headline: t.arr(t.str),
        full: t.arr(t.str),
        fees: t.arr(fee),
        primaryFee: fee,
        environments: t.arr(env),
        bootstrap: t.obj({ replicas: t.int, seed: t.int, unit: t.lit('day'), paired: t.bool }),
        campaign: t.obj({ jobs: t.int, shadows: t.int, realReplays: t.int, r3Sessions: t.int, annexSessions: t.int }),
        preregistrationSha256: t.str,
        metricUnit: t.ref('UnitId'),
        questionKey: t.key,
        metricKey: t.key,
        summaryKey: t.key,
        sealKey: t.key,
      }),
      definitions: t.obj({
        source: src,
        environments: t.arr(
          t.obj({
            id: env,
            market: t.lit('real', 'simulated'),
            rules: t.lit('touch', 'queue_and_impact', 'matching_engine'),
            role: t.lit('main', 'impact_robustness', 'shadow'),
            nameKey: t.key,
            definitionKey: t.key,
          }),
        ),
        commonRulesKey: t.key,
        perpLegKey: t.key,
        families: t.arr(t.obj({ id: t.ref('StrategyFamily'), nameKey: t.key })),
        strategies: t.arr(
          t.obj({
            id: t.str,
            family: t.ref('StrategyFamily'),
            set: t.lit('headline', 'size_replica', 'anchor'),
            clipBtc: t.nullable(t.num),
            nameKey: t.key,
            descriptionKey: t.key,
            frozenParams: t.rec(t.scalar),
          }),
        ),
        execution: t.arr(t.obj({ id: t.str, nameKey: t.key })),
        exploratory: t.arr(t.obj({ id: t.str, descriptionKey: t.key })),
        feeTables: t.arr(
          t.obj({
            id: fee,
            primary: t.bool,
            nameKey: t.key,
            descriptionKey: t.key,
            spotBp: t.obj({ maker: t.num, taker: t.num }),
            perpBp: t.obj({ maker: t.num, taker: t.num }),
            spotRoundTripBp: t.obj({ takerTaker: t.num, makerTaker: t.num, makerMaker: t.num }),
          }),
        ),
        feeUnit: t.ref('UnitId'),
        feesKey: t.key,
        impactR2: t.obj({ Y: t.num, exponent: t.num, permanentShare: t.num, kernelWeightShort: t.num, tau1S: t.num, tau2S: t.num, descriptionKey: t.key }),
        calibrated: t.obj({ vpinP80: t.num, kIBp: t.num, betaHy03s: t.num, betaHy1s: t.num }),
      }),
      verdicts: t.obj({
        source: src,
        fee,
        alpha: t.num,
        correction: t.lit('holm'),
        strategies: t.int,
        windows: t.int,
        days: t.int,
        bootstrapReplicas: t.int,
        hypotheses: t.arr(t.ref('XoverHypothesis')),
        h1: t.obj({ fisherCi95: t.ref('Interval'), fisherKey: t.key }),
        h3: t.obj({ pRho: t.num, pRomanoWolfMin: t.num, strategy: t.str, responseBp: t.num, relevanceMarginBp: t.num }),
        h4: t.obj({ chosenByR1: t.str, rankInR3: t.int, regretBp: t.num, rangeR3Bp: t.num }),
        verdictLabelKeys: t.obj({ confirmed: t.key, not_confirmed: t.key }),
        informativeKey: t.key,
        pValueKey: t.key,
        twoLeg: t.arr(
          t.obj({
            id: t.lit('D1', 'D2', 'D3'),
            statementKey: t.key,
            noteKey: t.key,
            estimate: E,
            unit: t.ref('UnitId'),
            ranks: t.nullable(t.obj({ statistic: t.lit('places_gained'), rankInR2: t.int, rankInR3: t.int, preregisteredFormulaHasOppositeSign: t.bool })),
            p: t.num,
            pHolm: t.num,
            reject: t.bool,
            verdict: t.lit('confirmed', 'not_confirmed'),
          }),
        ),
        twoLegKey: t.key,
        sensitivityWithoutT2T6: t.obj({ strategies: t.int, exploratory: t.bool, hypotheses: t.arr(t.obj(hypothesisFields)), sameVerdicts: t.bool, textKey: t.key }),
      }),
      rankings: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        rankRule: t.lit('descending_mean_pnl'),
        rows: t.arr(t.ref('XoverRankingRow')),
        headlineWithVip9: t.obj({ anyWins: t.bool, allLoseExcept: t.obj({ strategy: t.str, envs: t.arr(env), meanBp: t.num }) }),
        readingKey: t.key,
        turnoverReadingKey: t.key,
        t2ReadingKey: t.key,
      }),
      concordance: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        strategies: t.int,
        descriptive: t.bool,
        rows: t.arr(t.ref('XoverConcordanceRow')),
        bootstrap: t.obj({
          fee,
          replicas: t.int,
          thresholds: t.obj({ h1: t.num, h3: t.num }),
          rows: t.arr(
            t.obj({
              pair: t.str,
              a: t.str,
              b: t.str,
              point: t.num,
              p2_5: t.num,
              p25: t.num,
              p50: t.num,
              p75: t.num,
              p97_5: t.num,
              fractionAtMost0_5: t.num,
              fractionAtLeast0_9: t.num,
            }),
          ),
          noteKey: t.key,
        }),
        readingKey: t.key,
        factorialKey: t.key,
        impactRobustnessKey: t.key,
        zeroFeeKey: t.key,
      }),
      decomposition: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        identityKey: t.key,
        terms: t.arr(t.obj({ id: t.lit('costs', 'fidelity', 'response'), formula: t.str, nameKey: t.key, readingKey: t.key })),
        rows: t.arr(t.ref('XoverDecompositionRow')),
        significance: t.obj({
          fee,
          test: t.lit('romano_wolf_stepdown_one_sided'),
          alpha: t.num,
          relevanceRuleKey: t.key,
          tinyKey: t.key,
          tinyClipBtc: t.num,
          tinyExample: t.obj({ strategy: t.str, windows: t.int, responseTinyBp: t.num, responseNormalBp: t.num, allWindows: t.int, responseAllWindowsBp: t.num }),
          rows: t.arr(
            t.obj({
              strategy: t.str,
              responseBp: t.num,
              tStatistic: t.num,
              pAdjusted: t.num,
              significantWorseInR3: t.bool,
              relevant: t.bool,
              relevanceMarginBp: t.num,
              tiny: t.obj({ responseTinyBp: t.num, responseNormalBp: t.num, sizeDependentBp: t.num, windows: t.int }),
            }),
          ),
        }),
        seedDivergenceKey: t.key,
      }),
      pnl: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        ciMethodKey: t.key,
        readingKey: t.key,
        rebateArtefactKey: t.key,
        winners: t.obj({
          realFees: t.obj({ fees: t.arr(fee), anyHeadlineWins: t.bool, inactive: t.obj({ strategy: t.str, envs: t.arr(env), pnlBp: t.num }) }),
          rebate: t.obj({ fee, figureEnvs: t.arr(env), positiveMeans: t.arr(positiveMean), positiveMeansInOtherEnvs: t.arr(positiveMean) }),
        }),
        rows: t.arr(t.ref('XoverPnlRow')),
      }),
      turnover: t.obj({
        source: src,
        fee,
        definitionKey: t.key,
        spearmanTurnoverVsPnlR3: t.num,
        partialSpearmanR2R3GivenTurnover: t.num,
        rows: t.arr(
          t.obj({
            strategy: t.str,
            family: t.ref('StrategyFamily'),
            log10NotionalR3: t.num,
            log10NotionalR2: t.num,
            lnNotionalR3: t.num,
            pnlR2Bp: t.num,
            pnlR3Bp: t.num,
            rankResidualR2: t.num,
            rankResidualR3: t.num,
          }),
        ),
        terciles: t.arr(t.obj({ id: t.lit('low', 'mid', 'high'), nameKey: t.key, members: t.arr(t.str), spearmanR2R3: t.num })),
        readingKey: t.key,
        postFreezeNoteKey: t.key,
      }),
      execution: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        lowerIsBetter: t.bool,
        horizonMin: t.int,
        sessionS: t.int,
        entries: t.arr(t.str),
        sizesBtc: t.arr(t.int),
        rows: t.arr(t.obj({ fee, sizeBtc: t.int, env, entry: t.str, isBp: t.num, filledFraction: t.num })),
        orders: t.arr(t.obj({ fee, sizeBtc: t.int, env, bestFirst: t.arr(t.str) })),
        concordanceWithR3: t.arr(t.obj({ fee, sizeBtc: t.int, pair: t.str, a: t.str, b: t.str, spearman: t.num })),
        squareRootReference: t.obj({
          Y: t.num,
          sigma30minBp: t.num,
          volume30minBtc: t.num,
          takerFeeBp: t.num,
          formulaKey: t.key,
          rows: t.arr(t.obj({ sizeBtc: t.num, impactBp: t.num, impactPlusFeeBp: t.num })),
        }),
        definitionKey: t.key,
        readingKey: t.key,
      }),
      latencyAnnex: t.obj({
        source: src,
        exploratory: t.bool,
        environment: env,
        windows: t.arr(t.str),
        gridsMs: t.arr(t.int),
        unit: t.ref('UnitId'),
        rows: t.arr(
          t.obj({
            strategy: t.str,
            family: t.ref('StrategyFamily'),
            gridMs: t.int,
            latencyMs: t.int,
            mainRun: t.bool,
            netBpVip9: t.num,
            grossBp: t.num,
            fills: t.num,
            wallMinutes: t.num,
            windows: t.int,
          }),
        ),
        scopeKey: t.key,
        mixedComparisonKey: t.key,
        readingKey: t.key,
        costKey: t.key,
        finerGrids: t.obj({ tradeMoreAndLoseMore: t.arr(t.str), loseMoreWithFewerFills: t.arr(t.obj({ strategy: t.str, fillsAt1Ms: t.num, fillsAt100Ms: t.num })) }),
      }),
      reliability: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        informativeThreshold: t.num,
        pilot: t.obj({ windows: t.int, days: t.int, environments: t.arr(env) }),
        reliability: t.arr(t.obj({ period: t.lit('pilot', 'evaluation'), env, fee, spearmanBrown: t.num })),
        ceiling: t.arr(t.obj({ period: t.lit('pilot', 'evaluation'), pair: t.str, a: t.str, b: t.str, fee, observedRho: t.num, ceiling: t.num })),
        detail: t.arr(t.obj({ fee, env, halfCorrelation: t.num, spearmanBrown: t.num, varianceReliability: t.num, withinOverBetweenSd: t.num })),
        confirmatory: t.obj({
          fee,
          ceilingR2R3: t.num,
          ceilingShadowR3: t.num,
          disattenuatedR2R3: t.num,
          disattenuatedShadowR3: t.num,
          h1Informative: t.bool,
          h3Informative: t.bool,
        }),
        definitionKey: t.key,
        readingKey: t.key,
      }),
      fidelity: t.obj({
        source: src,
        samplingS: t.int,
        quantiles: t.arr(
          t.obj({
            market: t.lit('real', 'simulated'),
            env,
            study: t.lit('vpin', 'abs_ti_5s'),
            quantile: t.int,
            medianAcrossWindows: t.num,
            p10AcrossWindows: t.num,
            p90AcrossWindows: t.num,
            windows: t.int,
          }),
        ),
        vpinDefinedFraction: t.arr(
          t.obj({ market: t.lit('real', 'simulated'), env, medianAcrossWindows: t.num, p10AcrossWindows: t.num, p90AcrossWindows: t.num, windows: t.int }),
        ),
        activeWindows: t.arr(t.obj({ strategy: t.lit('T2', 'T6'), env, fractionOfWindowsActive: t.num, windows: t.int })),
        t2Thresholds: t.obj({ vpinMin: t.num, absTi5sMin: t.num, calibrationQuantile: t.int }),
        vpinDefinition: t.obj({ bucketBtc: t.num, buckets: t.int, definitionKey: t.key }),
        shadowVolumeLotsMedian: t.num,
        readingKey: t.key,
        notVolumeKey: t.key,
      }),
      exploratory: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        m2fa: t.obj({ rows: t.arr(t.obj({ fee, env, m2faBp: t.num, m2SameFeeBp: t.num })), definitionKey: t.key, readingKey: t.key }),
        twoLegSensitivity: t.obj({
          environments: t.arr(env),
          rows: t.arr(t.obj({ strategy: t.str, variant: t.str, params: t.rec(t.num), meanBp: t.rec(t.num) })),
          readingKey: t.key,
        }),
        p0: t.obj({ identicalInAllWindows: t.bool, meanPerpGrossUsdt: t.num, readingKey: t.key }),
        seedDivergence: t.obj({
          rows: t.arr(
            t.obj({
              entry: t.str,
              windows: t.int,
              fractionDiverged: t.num,
              meanAbsMidDiffBpMedian: t.obj({
                all: t.nullable(t.num),
                at1s: t.nullable(t.num),
                at10s: t.nullable(t.num),
                at60s: t.nullable(t.num),
                at600s: t.nullable(t.num),
                at3600s: t.nullable(t.num),
              }),
            }),
          ),
          readingKey: t.key,
        }),
      }),
      deviations: t.obj({ source: src, items: t.arr(t.obj({ id: t.int, textKey: t.key })) }),
      conclusions: t.obj({
        source: src,
        items: t.arr(t.obj({ id: t.int, titleKey: t.key, pointKeys: t.arr(t.key) })),
        findingKeys: t.arr(t.key),
        profitabilityKey: t.key,
      }),
    }),
  },
};

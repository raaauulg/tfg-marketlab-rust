// Block 3: signal filtering with machine learning (study 2 of the second part).
//
// The official tables of the four tracks are CSV; the per-trade gross edge, the top-quantile table, the summary,
// the discovered programs, the mechanisms and the verdicts only exist in Markdown and are transcribed from there.

import { capture } from '../lib/markdown.mjs';
import { agrees, parseEstimate, parseInterval, parseNumber, parseQuantity, parseSlashList } from '../lib/numbers.mjs';
import { t } from '../lib/schema.mjs';
import { csvRef, jsonRef, tableRef, textRef } from '../lib/sources.mjs';
import { ENVS5, FEES, mustAgree, mustCount, plain } from './common.mjs';

const DIR = 'docs/fase2/mlfilter';
const README = `${DIR}/README.md`;
const HARNESS = `${DIR}/arnes/HARNESS.md`;
const PNL_STUDY1 = 'docs/fase2/results/tab_pnl_completa.csv';
const BASES = ['T3', 'T4', 'T5'];

const TRACKS = [
  { id: 'track0', dir: 'track0-metalabel', entries: ['t0_T3', 't0_T4', 't0_T5'] },
  { id: 'track1', dir: 'track1-deep', entries: ['t1_T3', 't1_T4', 't1_T4_gap', 't1_T5'] },
  { id: 'track2', dir: 'track2-rl', entries: ['t2_T3', 't2_T4', 't2_T5', 't2_T5_r1', 't2_T5_x'] },
  { id: 'track3', dir: 'track3-discovery', entries: ['t3_T3', 't3_T4', 't3_T5'] },
];
const ROLE = { t1_T4_gap: 'ablation', t2_T5_r1: 'probe', t2_T5_x: 'probe' };
const trackOfDir = Object.fromEntries(TRACKS.map((tr) => [tr.dir, tr.id]));
const file = (track, name) => `${DIR}/${track.dir}/${name}`;
const est = (value, lo, hi) => ({ value, ci95: [lo, hi] });

/** "track1-deep:t1_T4_gap" or "unfiltered:T4" as { track, entry }. */
function splitEntry(text, where) {
  const m = /^([\w-]+):(\w+)$/.exec(text);
  if (!m) throw new Error(`${where}: malformed entry "${text}"`);
  if (m[1] === 'unfiltered') return { track: 'unfiltered', entry: m[2] };
  if (!trackOfDir[m[1]]) throw new Error(`${where}: unknown track in "${text}"`);
  return { track: trackOfDir[m[1]], entry: m[2] };
}

/** Merges the rows of the four tracks; a row repeated in several files must be identical in all of them. */
function mergeRows(what, lists, keyOf) {
  const seen = new Map();
  for (const { source, rows } of lists) {
    for (const row of rows) {
      const key = keyOf(row);
      const text = JSON.stringify(row);
      if (!seen.has(key)) seen.set(key, { row, text, source });
      else if (seen.get(key).text !== text) {
        throw new Error(`cross-check failed: ${what} row ${key} differs between ${seen.get(key).source} and ${source}`);
      }
    }
  }
  return [...seen.values()].map((v) => v.row);
}

function buildEntries(sources) {
  const entries = [];
  for (const track of TRACKS) {
    const official = sources.json(file(track, 'official.json'));
    const ids = Object.keys(official.entries).sort();
    if (ids.join() !== [...track.entries].sort().join()) throw new Error(`${file(track, 'official.json')}: entries changed: ${ids.join(', ')}`);
    for (const id of track.entries) {
      const e = official.entries[id];
      if (!BASES.includes(e.base)) throw new Error(`${file(track, 'official.json')}: unexpected base of ${id}`);
      entries.push({
        id,
        track: track.id,
        base: e.base,
        role: ROLE[id] ?? 'main',
        filterParams: e.filter?.params ?? {},
        nameKey: `mlfilter.entry.${id}.name`,
        descriptionKey: `mlfilter.entry.${id}.description`,
      });
    }
  }
  for (const base of BASES) {
    entries.push({
      id: base,
      track: 'unfiltered',
      base,
      role: 'unfiltered',
      filterParams: {},
      nameKey: `mlfilter.entry.unfiltered.${base}.name`,
      descriptionKey: `mlfilter.entry.unfiltered.${base}.description`,
    });
  }
  return entries;
}

function buildMeta(sources, entries) {
  const readme = sources.markdown(README);
  const design = plain(readme.text(/^Diseño$/));
  capture(design, /conjunto de desarrollo \(21 sep [–-] 15 oct 2026, 97 ventanas\)/, README, 'the development set');
  capture(design, /corre sobre las 83 ventanas de 16 oct [–-] 7 nov en R1, R2, R3-sombra y R3, con las cuatro tablas de comisión/, README, 'the official evaluation');
  const tracks = TRACKS.map((track) => {
    const frozen = sources.read(file(track, 'FROZEN')).trim();
    if (!/^[0-9a-f]{64}$/.test(frozen)) throw new Error(`${file(track, 'FROZEN')}: not a sha256`);
    const meta = sources.json(file(track, 'tablas/meta.json'));
    if (meta.freeze.prereg_sha256 !== frozen) throw new Error(`cross-check failed: pre-registration hash of ${track.id} differs between FROZEN and meta.json`);
    if (meta.B !== 10000 || meta.seed !== 20261111 || meta.windows !== 83) throw new Error(`${file(track, 'tablas/meta.json')}: bootstrap settings or windows changed`);
    if (Object.values(meta.missing).some((n) => n !== 0)) throw new Error(`${file(track, 'tablas/meta.json')}: missing cells`);
    return {
      id: track.id,
      directory: track.dir,
      entries: track.entries,
      preregistrationSha256: frozen,
      nameKey: `mlfilter.track.${track.id}.name`,
      methodKey: `mlfilter.track.${track.id}.method`,
      resultKey: `mlfilter.track.${track.id}.result`,
      mechanismKey: `mlfilter.track.${track.id}.mechanism`,
    };
  });
  const meta0 = sources.json(file(TRACKS[0], 'tablas/meta.json'));
  const shortcuts = Object.entries(meta0.never_shortcut);
  mustCount(`${file(TRACKS[0], 'tablas/meta.json')}: never_shortcut entries`, shortcuts, 3);
  const verified = shortcuts.flatMap(([, v]) => v.verification);
  return {
    source: [
      textRef(README, 'Diseño'),
      ...TRACKS.map((track) => jsonRef(file(track, 'tablas/meta.json'), 'freeze.prereg_sha256, B, seed, windows, missing')),
      jsonRef(file(TRACKS[0], 'tablas/meta.json'), 'never_shortcut'),
    ],
    questionKey: 'mlfilter.meta.question',
    designKey: 'mlfilter.meta.design',
    disciplineKey: 'mlfilter.meta.discipline',
    bases: BASES,
    environments: ENVS5,
    fees: FEES,
    primaryFee: 'vip9',
    unit: 'bp_clip_window',
    development: { period: { from: '2026-09-21', to: '2026-10-15' }, windows: 97 },
    evaluation: { period: { from: '2026-10-16', to: '2026-11-07' }, windows: 83 },
    bootstrap: { replicas: meta0.B, seed: meta0.seed, unit: 'day' },
    tracks,
    entries,
    neverTradesShortcut: {
      entries: shortcuts.map(([id]) => id),
      r3SessionsVerified: verified.length,
      r3SessionsIdenticalToShadow: verified.filter((v) => v.log_hash === v.shadow && v.pnl_zero === true && v.n_fills === 0).length,
      windowsSubstitutedPerEntry: shortcuts[0][1].substituted,
      textKey: 'mlfilter.meta.neverTradesShortcut',
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------

const PNL_COLUMNS = { entry: 'string', env: 'string', fee: 'string', mean_net_bp: 'number', ci95_lo: 'number', ci95_hi: 'number', windows: 'int' };
const DELTA_COLUMNS = { entry: 'string', vs: 'string', env: 'string', fee: 'string', mean_diff_bp: 'number', ci95_lo: 'number', ci95_hi: 'number', p_le_0: 'number' };
const ENVDIFF_COLUMNS = { entry: 'string', diff: 'string', fee: 'string', mean_diff_bp: 'number', ci95_lo: 'number', ci95_hi: 'number', p_le_0: 'number', p_ge_0: 'number' };
const RHO_COLUMNS = {
  fee: 'string',
  pair: 'string',
  n_entries: 'int',
  spearman: 'number',
  spearman_ci95_lo: 'number',
  spearman_ci95_hi: 'number',
  kendall_b: 'number',
  kendall_ci95_lo: 'number',
  kendall_ci95_hi: 'number',
};
const ACCEPT_COLUMNS = {
  entry: 'string',
  env: 'string',
  events: 'number',
  accepted: 'number',
  accept_rate: 'number',
  mean_size: 'number?',
  managed: 'number',
  passive_entries: 'number',
  passive_entry_fill: 'number?',
  converted: 'number',
};
const EXPECTED_ROWS = {
  tab_pnl: [120, 200, 220, 180],
  tab_delta: [60, 220, 260, 180],
  tab_envdiff: [72, 96, 120, 72],
  tab_rho: [16, 16, 16, 16],
  tab_accept: [15, 35, 40, 30],
};

function readTables(sources, name, columns) {
  return TRACKS.map((track, i) => {
    const path = file(track, `tablas/${name}.csv`);
    const { rows } = sources.csv(path, columns);
    mustCount(`${path}: rows`, rows, EXPECTED_ROWS[name][i]);
    return { track, path, rows };
  });
}

function checkEnvFee(row, path) {
  if (!ENVS5.includes(row.env) || !FEES.includes(row.fee)) throw new Error(`${path}: unexpected environment or fee in ${JSON.stringify(row)}`);
}

function buildPnl(sources, entries) {
  const tables = readTables(sources, 'tab_pnl', PNL_COLUMNS);
  const known = new Map(entries.map((e) => [`${e.track}:${e.id}`, e]));
  const rows = mergeRows(
    'tab_pnl.csv',
    tables.map(({ path, rows: list }) => ({
      source: path,
      rows: list.map((r) => {
        checkEnvFee(r, path);
        const { track, entry } = splitEntry(r.entry, path);
        if (!known.has(`${track}:${entry}`)) throw new Error(`${path}: entry ${r.entry} is not in official.json`);
        return { entry, track, base: known.get(`${track}:${entry}`).base, env: r.env, fee: r.fee, pnl: est(r.mean_net_bp, r.ci95_lo, r.ci95_hi), windows: r.windows };
      }),
    })),
    (r) => `${r.track}:${r.entry}|${r.env}|${r.fee}`,
  );
  mustCount('mlfilter tab_pnl.csv: distinct rows of the four tracks', rows, entries.length * ENVS5.length * FEES.length);
  // The unfiltered bases are the entries T3, T4 and T5 of study 1.
  const study1 = sources.csv(PNL_STUDY1, {
    estrategia: 'string',
    familia: 'string',
    entorno: 'string',
    comision: 'string',
    pnl_neta_bp_media: 'number',
    ic95_inf: 'number',
    ic95_sup: 'number',
    ventanas: 'int',
  }).rows;
  for (const r of rows.filter((x) => x.track === 'unfiltered')) {
    const s = study1.find((x) => x.estrategia === r.entry && x.entorno === r.env && x.comision === r.fee);
    if (!s) throw new Error(`${PNL_STUDY1}: ${r.entry}/${r.env}/${r.fee} not found`);
    mustAgree(`unfiltered ${r.entry} in ${r.env} with ${r.fee} (study 2 against study 1)`, r.pnl.value, s.pnl_neta_bp_media, 6e-6 * Math.abs(s.pnl_neta_bp_media) + 1e-9);
  }
  return {
    source: [...tables.map(({ path }) => csvRef(path)), csvRef(PNL_STUDY1, 'unfiltered bases checked against study 1')],
    unit: 'bp_clip_window',
    rows,
    readingKey: 'mlfilter.pnl.reading',
    opportunityCostKey: 'mlfilter.pnl.opportunityCost',
  };
}

function buildDelta(sources) {
  const tables = readTables(sources, 'tab_delta', DELTA_COLUMNS);
  const rows = mergeRows(
    'tab_delta.csv',
    tables.map(({ path, rows: list }) => ({
      source: path,
      rows: list.map((r) => {
        checkEnvFee(r, path);
        const a = splitEntry(r.entry, path);
        const b = splitEntry(r.vs, path);
        if (b.track !== 'unfiltered' && b.track !== 'track0') throw new Error(`${path}: unexpected reference "${r.vs}"`);
        return { entry: a.entry, track: a.track, versus: b.track, versusEntry: b.entry, env: r.env, fee: r.fee, difference: est(r.mean_diff_bp, r.ci95_lo, r.ci95_hi), pAtMostZero: r.p_le_0 };
      }),
    })),
    (r) => `${r.track}:${r.entry}|${r.versus}|${r.env}|${r.fee}`,
  );
  mustCount('mlfilter tab_delta.csv: distinct rows of the four tracks', rows, 540);
  return {
    source: tables.map(({ path }) => csvRef(path)),
    unit: 'bp_clip_window',
    paired: true,
    rows,
    readingKey: 'mlfilter.delta.reading',
  };
}

function buildEnvDiff(sources) {
  const tables = readTables(sources, 'tab_envdiff', ENVDIFF_COLUMNS);
  const rows = tables.flatMap(({ path, rows: list }) =>
    list.map((r) => {
      if (!FEES.includes(r.fee)) throw new Error(`${path}: unexpected fee ${r.fee}`);
      const m = /^(\w+)-(\w+)$/.exec(r.diff);
      if (!m || !ENVS5.includes(m[1]) || !ENVS5.includes(m[2])) throw new Error(`${path}: unexpected difference "${r.diff}"`);
      const e = splitEntry(r.entry, path);
      return { entry: e.entry, track: e.track, pair: r.diff, a: m[1], b: m[2], fee: r.fee, difference: est(r.mean_diff_bp, r.ci95_lo, r.ci95_hi), pAtMostZero: r.p_le_0, pAtLeastZero: r.p_ge_0 };
    }),
  );
  mustCount('mlfilter tab_envdiff.csv: rows of the four tracks', rows, 360);
  return { source: tables.map(({ path }) => csvRef(path)), unit: 'bp_clip_window', paired: true, rows, readingKey: 'mlfilter.envDiff.reading' };
}

function buildConcordance(sources) {
  const tables = readTables(sources, 'tab_rho', RHO_COLUMNS);
  const rows = tables.flatMap(({ track, path, rows: list }) =>
    list.map((r) => {
      const [a, b] = r.pair.split('~');
      if (!FEES.includes(r.fee) || !ENVS5.includes(a) || b !== 'R3') throw new Error(`${path}: unexpected row ${r.fee}/${r.pair}`);
      return {
        track: track.id,
        fee: r.fee,
        pair: r.pair,
        a,
        b,
        entries: r.n_entries,
        spearman: est(r.spearman, r.spearman_ci95_lo, r.spearman_ci95_hi),
        kendallB: est(r.kendall_b, r.kendall_ci95_lo, r.kendall_ci95_hi),
      };
    }),
  );
  mustCount('mlfilter tab_rho.csv: rows of the four tracks', rows, 64);
  return { source: tables.map(({ path }) => csvRef(path)), unit: 'dimensionless', rows, readingKey: 'mlfilter.concordance.reading' };
}

function buildAcceptance(sources) {
  const tables = readTables(sources, 'tab_accept', ACCEPT_COLUMNS);
  const rows = mergeRows(
    'tab_accept.csv',
    tables.map(({ path, rows: list }) => ({
      source: path,
      rows: list.map((r) => {
        if (!ENVS5.includes(r.env)) throw new Error(`${path}: unexpected environment ${r.env}`);
        const e = splitEntry(r.entry, path);
        return {
          entry: e.entry,
          track: e.track,
          env: r.env,
          eventsPerWindow: r.events,
          acceptedPerWindow: r.accepted,
          acceptRate: r.accept_rate,
          meanSize: r.mean_size,
          managedPerWindow: r.managed,
          passiveEntriesPerWindow: r.passive_entries,
          passiveEntryFill: r.passive_entry_fill,
          convertedPerWindow: r.converted,
          // track0 never trades: its R3 sessions ran only on the five verification windows.
          windowsBasis: e.track === 'track0' && r.env === 'R3' ? 'verification_windows' : 'all_windows',
        };
      }),
    })),
    (r) => `${r.track}:${r.entry}|${r.env}`,
  );
  mustCount('mlfilter tab_accept.csv: distinct rows of the four tracks', rows, 75);
  // The summary gives the passive fill of the entries with frequent passive orders, from R1 to R2 to R3.
  const row = (entry, env) => rows.find((r) => r.entry === entry && r.env === env);
  const readme = plain(sources.markdown(README).text(/^Resultados \(VIP9, R3/));
  const sentence = capture(
    readme,
    /en las tres entradas con órdenes pasivas frecuentes, el llenado cae de R1 a R2 y R3: (.+?) \(tab_accept\)\./u,
    README,
    'the passive fill by entry',
  );
  const SHOWN = ['R1', 'R2', 'R3'];
  const byEntry = sentence[1].split(/;\s*/).map((part) => {
    const m = capture(part, /^(\w+) (\S+) % → (\S+) % → (\S+) %$/u, README, `the passive fill in "${part}"`);
    if (!row(m[1], 'R1')) throw new Error(`${README}: unknown entry ${m[1]} in the passive fill`);
    const publishedPercent = Object.fromEntries(SHOWN.map((env, i) => [env, parseNumber(m[2 + i], 'es')]));
    const fraction = Object.fromEntries(ENVS5.map((env) => [env, row(m[1], env).passiveEntryFill]));
    for (const env of SHOWN) {
      if (!agrees(publishedPercent[env], 100 * fraction[env], 1)) {
        throw new Error(`cross-check failed: ${README} shows ${publishedPercent[env]} % for the passive fill of ${m[1]} in ${env}, tab_accept.csv says ${100 * fraction[env]} %`);
      }
    }
    if (!(fraction.R1 > fraction.R2 && fraction.R2 > fraction.R3)) throw new Error(`cross-check failed: the passive fill of ${m[1]} does not fall from R1 to R2 to R3`);
    return { entry: m[1], publishedPercent, fraction, passiveEntriesPerWindow: Object.fromEntries(SHOWN.map((env) => [env, row(m[1], env).passiveEntriesPerWindow])) };
  });
  mustCount(`${README}: entries of the passive fill`, byEntry, 3);
  // "Frequent": every entry of the summary places more passive orders per window than any entry it leaves out.
  const named = new Set(byEntry.map((e) => e.entry));
  for (const env of SHOWN) {
    const others = rows.filter((r) => r.env === env && !named.has(r.entry) && r.passiveEntriesPerWindow > 0).map((r) => r.passiveEntriesPerWindow);
    const least = Math.min(...byEntry.map((e) => e.passiveEntriesPerWindow[env]));
    if (others.some((n) => n >= least)) throw new Error(`cross-check failed: ${README} leaves out an entry with as many passive orders in ${env} as the ones it lists`);
  }
  return {
    source: [...tables.map(({ path }) => csvRef(path)), textRef(README, 'Resultados (VIP9, R3, pb por ventana de 6 h)', 'passive fill by entry; checked against tab_accept.csv')],
    rateUnit: 'fraction',
    rows,
    passiveFill: { environments: SHOWN, byEntry, readingKey: 'mlfilter.acceptance.passiveFill' },
    readingKey: 'mlfilter.acceptance.reading',
  };
}

// ---------------------------------------------------------------------------------------------------------------------

const COST_HEADER = ['Tabla', 'Maker/maker', 'Maker/taker'];
const EDGE_HEADER = ['Entrada', 'Entorno', 'bruta/op entrada [IC]', 'op/ventana', 'bruta/op base [IC]', 'op/ventana base'];
const QUANTILE_HEADER = ['Base', 'Bruto medio (bp)', 'Top 10 %', 'Top 1 %', 'Top 0,1 %', 'Spearman(pred, bruto)'];
const PASSIVE_HEADER = ['Entorno', 'T3', 'T5'];

function buildCosts(sources) {
  const doc = sources.markdown(HARNESS);
  const table = doc.table({ heading: /^Arnés común de mlfilter$/, header: COST_HEADER });
  mustCount(`${HARNESS}: rows of the round-trip cost table`, table.cells, 2);
  if (table.cells[0][0] !== 'VIP9' || table.cells[1][0] !== 'lp_rebate' || table.cells[1][2] !== '—') throw new Error(`${HARNESS}: the round-trip cost table changed`);
  const q = (cell) => {
    const parsed = parseQuantity(cell, 'es');
    if (parsed.unit !== 'bp') throw new Error(`${HARNESS}: cost without unit: "${cell}"`);
    return parsed.value;
  };
  const text = plain(doc.text(/^1\. Conjunto de desarrollo/));
  const fact = capture(
    text,
    /la ventaja bruta media por operación es de (\S+) a (\S+) bp, y la comisión de ida y vuelta con VIP9 es de (\S+) bp \(2 × (\S+)\)\. P\(net_bp_vip9 > 0\) es de (\S+)[–-](\S+) %/,
    HARNESS,
    'the key fact of the development set',
  );
  const taker = parseNumber(fact[4], 'es');
  const takerTaker = parseNumber(fact[3], 'es');
  mustAgree('VIP9 round trip as a taker = 2 × spot taker fee', takerTaker, 2 * taker, 1e-9);
  return {
    source: [tableRef(HARNESS, table.heading, COST_HEADER), textRef(HARNESS, '1. Conjunto de desarrollo', 'key fact for the design')],
    unit: 'bp',
    roundTrip: [
      { fee: 'vip9', takerTaker, makerTaker: q(table.cells[0][2]), makerMaker: q(table.cells[0][1]) },
      { fee: 'lp_rebate', takerTaker: null, makerTaker: null, makerMaker: q(table.cells[1][1]) },
    ],
    vip9SpotTakerBp: taker,
    development: {
      grossPerTradeBp: [parseNumber(fact[1], 'es'), parseNumber(fact[2], 'es')],
      probabilityNetPositivePercent: [parseNumber(fact[5], 'es'), parseNumber(fact[6], 'es')],
    },
    readingKey: 'mlfilter.costs.reading',
  };
}

function buildGrossEdge(sources, entries, costs) {
  const specs = [
    { track: TRACKS[1], heading: /^3\.1 Bruta por operación/, expected: 20 },
    { track: TRACKS[3], heading: /^3\.4 Ventaja bruta por operación/, expected: 15 },
  ];
  const known = new Map(entries.map((e) => [e.id, e]));
  const rows = [];
  const bases = new Map();
  const refs = [];
  for (const { track, heading, expected } of specs) {
    const path = file(track, 'RESULTS.md');
    const table = sources.markdown(path).table({ heading, header: EDGE_HEADER });
    mustCount(`${path}: rows of the per-trade gross edge table`, table.cells, expected);
    refs.push(tableRef(path, table.heading, EDGE_HEADER));
    for (const cells of table.cells) {
      const entry = known.get(cells[0]);
      if (!entry || entry.track !== track.id || !ENVS5.includes(cells[1])) throw new Error(`${path}: unexpected row ${cells[0]}/${cells[1]}`);
      const evaluable = cells[2] !== 'no evaluable (0 op.)';
      const base = { grossPerTrade: parseEstimate(cells[4], 'es'), tradesPerWindow: parseNumber(cells[5], 'es') };
      const key = `${entry.base}|${cells[1]}`;
      if (bases.has(key) && JSON.stringify(bases.get(key)) !== JSON.stringify(base)) throw new Error(`cross-check failed: base ${key} differs between the per-trade tables`);
      bases.set(key, base);
      rows.push({
        entry: entry.id,
        track: track.id,
        base: entry.base,
        env: cells[1],
        grossPerTrade: evaluable ? parseEstimate(cells[2], 'es') : null,
        tradesPerWindow: parseNumber(cells[3], 'es'),
      });
    }
  }
  const baseRows = [];
  for (const base of BASES) {
    for (const env of ENVS5) {
      const b = bases.get(`${base}|${env}`);
      if (!b) throw new Error(`per-trade gross edge of the unfiltered base ${base} in ${env} not found`);
      baseRows.push({ base, env, ...b });
    }
  }
  const taker = costs.roundTrip[0].takerTaker;
  const best = Math.max(...rows.filter((r) => r.grossPerTrade).map((r) => r.grossPerTrade.value));
  return {
    source: refs,
    unit: 'bp_per_trade',
    definitionKey: 'mlfilter.grossEdge.definition',
    rows,
    bases: baseRows,
    largestGrossPerTrade: best,
    vip9RoundTripTakerBp: taker,
    readingKey: 'mlfilter.grossEdge.reading',
  };
}

function buildTopQuantile(sources, costs) {
  const path = file(TRACKS[0], 'DISENO.md');
  const doc = sources.markdown(path);
  const heading = /^2\. Exploración inicial/;
  const table = doc.table({ heading, header: QUANTILE_HEADER });
  mustCount(`${path}: rows of the top-quantile table`, table.cells, 3);
  const rows = table.cells.map((cells, i) => {
    if (cells[0] !== BASES[i]) throw new Error(`${path}: row ${i + 1} of the top-quantile table is "${cells[0]}"`);
    const n = cells.slice(1).map((c) => parseNumber(c, 'es'));
    return { base: cells[0], meanGross: n[0], top10Percent: n[1], top1Percent: n[2], top0_1Percent: n[3], spearmanPredictedVsGross: n[4] };
  });
  const text = plain(doc.text(heading));
  const cost = capture(text, /Los (\S+) bp de la ida y vuelta con VIP9 no se alcanzan en ningún cuantil/, path, 'the round-trip cost');
  mustAgree('round-trip cost in the top-quantile section', parseNumber(cost[1], 'es'), costs.roundTrip[0].takerTaker, 1e-9);
  const prob = capture(text, /P\(bruto > 4,6 bp\) es como mucho del (\S+)[–-](\S+) %, incluso en el top 0,1 %/, path, 'the probability of exceeding the cost');
  const passive = doc.table({ heading, header: PASSIVE_HEADER });
  mustCount(`${path}: rows of the passive fill table`, passive.cells, 2);
  const fills = passive.cells.map((cells, i) => {
    const m = capture(cells[0], /^(R1|R2) \((.+)\)$/, path, `the environment in "${cells[0]}"`);
    if (m[1] !== ['R1', 'R2'][i]) throw new Error(`${path}: row ${i + 1} of the passive fill table is "${cells[0]}"`);
    const pct = (cell) => {
      const parsed = parseQuantity(cell, 'es');
      if (parsed.unit !== 'percent') throw new Error(`${path}: fill without %: "${cell}"`);
      return parsed.value / 100;
    };
    return { env: m[1], T3: pct(cells[1]), T5: pct(cells[2]) };
  });
  return {
    source: [tableRef(path, table.heading, QUANTILE_HEADER), tableRef(path, table.heading, PASSIVE_HEADER, 'passive fills within 5 s in development')],
    unit: 'bp_per_trade',
    sample: 'development_cross_validation',
    rows,
    largestTopQuantile: Math.max(...rows.flatMap((r) => [r.top10Percent, r.top1Percent, r.top0_1Percent])),
    vip9RoundTripTakerBp: costs.roundTrip[0].takerTaker,
    probabilityAboveCostPercent: [parseNumber(prob[1], 'es'), parseNumber(prob[2], 'es')],
    passiveFillWithin5s: fills,
    definitionKey: 'mlfilter.topQuantile.definition',
    readingKey: 'mlfilter.topQuantile.reading',
    passiveKey: 'mlfilter.topQuantile.passive',
  };
}

const SUMMARY_HEADER = ['Pista', 'Mejor entrada', 'PnL neta R3', 'Lectura'];

function buildSummary(sources, pnl, delta, edge) {
  const doc = sources.markdown(README);
  const heading = /^Resultados \(VIP9, R3/;
  const table = doc.table({ heading, header: SUMMARY_HEADER });
  mustCount(`${README}: rows of the summary table`, table.cells, 5);
  const r3 = (entry) => pnl.rows.find((r) => r.entry === entry && r.env === 'R3' && r.fee === 'vip9').pnl;
  const check = (shown, value, decimals, what) => {
    if (!agrees(shown, value, decimals)) throw new Error(`cross-check failed: ${README} shows ${shown} for ${what}, the official table says ${value}`);
  };
  const spec = [
    { id: 'abstain', track: 'track0', entries: ['t0_T3', 't0_T4', 't0_T5'], best: 'abstenerse siempre' },
    { id: 'tcn', track: 'track1', entries: ['t1_T3', 't1_T4', 't1_T5'], best: 'TCN (T3/T4/T5)' },
    { id: 'dislocation', track: 'track1', entries: ['t1_T4_gap'], best: 'regla de dislocación T4' },
    { id: 'bandit', track: 'track2', entries: ['t2_T3', 't2_T4', 't2_T5'], best: 'bandido contextual' },
    { id: 'rules', track: 'track3', entries: ['t3_T3', 't3_T4', 't3_T5'], best: 'reglas descubiertas' },
  ];
  const rows = table.cells.map((cells, i) => {
    const s = spec[i];
    if (cells[0] !== s.track || cells[1] !== s.best) throw new Error(`${README}: row ${i + 1} of the summary table is "${cells[0]} | ${cells[1]}"`);
    const cell = cells[2];
    if (s.id === 'abstain' || s.id === 'tcn') {
      if (cell !== '0') throw new Error(`${README}: expected 0 for ${s.id}`);
      s.entries.forEach((e) => check(0, r3(e).value, 6, e));
    } else if (s.id === 'dislocation') {
      const e = parseEstimate(cell, 'es');
      check(e.value, r3('t1_T4_gap').value, 1, 't1_T4_gap');
      check(e.ci95[0], r3('t1_T4_gap').ci95[0], 1, 't1_T4_gap (lower bound)');
      check(e.ci95[1], r3('t1_T4_gap').ci95[1], 1, 't1_T4_gap (upper bound)');
    } else {
      const m = s.id === 'bandit' ? capture(cell, /^≈ 0 \((.+)\)$/u, README, 'the bandit figures') : [null, cell];
      parseSlashList(m[1], 'es').forEach((shown, k) => check(shown, r3(s.entries[k]).value, s.id === 'bandit' ? 2 : 1, s.entries[k]));
    }
    return {
      id: s.id,
      track: s.track,
      entries: s.entries,
      pnlR3Vip9: s.entries.map((e) => ({ entry: e, pnl: r3(e) })),
      approximatelyZero: s.id === 'bandit',
      bestEntryKey: `mlfilter.summary.${s.id}.bestEntry`,
      readingKey: `mlfilter.summary.${s.id}.reading`,
    };
  });
  // Figures quoted in the reading column.
  const gain = capture(table.cells[0][3], /en \+([\d  ]+) \/ \+([\d  ]+) \/ \+([\d  ]+) \(T3\/T4\/T5\), p < 10⁻⁴/u, README, 'the gain of abstaining');
  BASES.forEach((base, k) => {
    const d = delta.rows.find((r) => r.entry === `t0_${base}` && r.versus === 'unfiltered' && r.env === 'R3' && r.fee === 'vip9');
    check(parseNumber(gain[k + 1], 'es'), d.difference.value, 0, `the gain of abstaining on ${base}`);
    if (d.pAtMostZero !== 0) throw new Error(`cross-check failed: p of the gain of abstaining on ${base}`);
  });
  const range = capture(table.cells[4][3], /Ventaja bruta (\S+)[–-](\S+) pb por operación, insuficiente frente a (\S+) pb/, README, 'the gross edge of the discovered rules');
  const e = (entry) => edge.rows.find((r) => r.entry === entry && r.env === 'R3').grossPerTrade.value;
  check(parseNumber(range[1], 'es'), e('t3_T3'), 1, 'gross edge of t3_T3');
  check(parseNumber(range[2], 'es'), e('t3_T5'), 1, 'gross edge of t3_T5');
  check(parseNumber(range[3], 'es'), edge.vip9RoundTripTakerBp, 6, 'the round-trip cost');
  const conclusions = doc.list(heading, { after: /^Conclusiones:/ });
  mustCount(`${README}: conclusions`, conclusions, 5);
  return {
    source: [tableRef(README, table.heading, SUMMARY_HEADER, 'figures checked against the official tables'), textRef(README, table.heading, 'conclusions')],
    fee: 'vip9',
    env: 'R3',
    unit: 'bp_clip_window',
    rows,
    conclusionKeys: conclusions.map((_, i) => `mlfilter.conclusion.${i + 1}`),
    headlineKey: 'mlfilter.summary.headline',
  };
}

function buildDislocation(sources, entries, pnl, acceptance, envDiff, edge) {
  const track = TRACKS[1];
  const path = file(track, 'RESULTS.md');
  const doc = sources.markdown(path);
  const text = plain(doc.text(/^3\. Tasa de aceptación/));
  const none = capture(text, /En R3 hay (\d+) de (\d+) ventanas sin ninguna aceptación/, path, 'the windows without acceptance');
  const times = capture(text, /La diferencia de (\d+) veces en la tasa de dislocaciones perp→spot > (\d+) pb entre la cinta real y el mercado simulado/, path, 'the dislocation ratio');
  const entry = entries.find((e) => e.id === 't1_T4_gap');
  if (entry.filterParams.thr_bp !== Number(times[2]) || entry.filterParams.hold_s !== 10) throw new Error(`cross-check failed: parameters of the dislocation rule`);
  capture(text, /horizonte fijo de 10 s con salida a mercado, sin entradas pasivas/, path, 'the action of the dislocation rule');
  const p = (env, fee) => pnl.rows.find((r) => r.entry === 't1_T4_gap' && r.env === env && r.fee === fee).pnl;
  const a = (env) => acceptance.rows.find((r) => r.entry === 't1_T4_gap' && r.env === env);
  const g = (env) => edge.rows.find((r) => r.entry === 't1_T4_gap' && r.env === env);
  const b = (env) => edge.bases.find((r) => r.base === 'T4' && r.env === env);
  mustAgree('dislocation ratio between the simulated market and the real tape', a('R3').acceptedPerWindow / a('R1').acceptedPerWindow, Number(times[1]), 0.5);
  return {
    source: [
      textRef(path, '3. Tasa de aceptación, horizontes elegidos y latencia'),
      csvRef(file(track, 'tablas/tab_pnl.csv')),
      csvRef(file(track, 'tablas/tab_accept.csv')),
      csvRef(file(track, 'tablas/tab_envdiff.csv')),
      tableRef(path, '3.1 Bruta por operación (comisión cero; H5)', EDGE_HEADER),
      jsonRef(file(track, 'official.json'), 'entries.t1_T4_gap.filter.params'),
    ],
    entry: 't1_T4_gap',
    base: 'T4',
    thresholdBp: entry.filterParams.thr_bp,
    holdS: entry.filterParams.hold_s,
    byEnv: ENVS5.map((env) => ({
      env,
      market: env === 'R1' || env === 'R2' ? 'real' : 'simulated',
      pnlVip9: p(env, 'vip9'),
      pnlZeroFee: p(env, 'zero'),
      eventsPerWindow: a(env).eventsPerWindow,
      acceptedPerWindow: a(env).acceptedPerWindow,
      acceptRate: a(env).acceptRate,
      grossPerTrade: g(env).grossPerTrade,
      baseGrossPerTrade: b(env).grossPerTrade,
    })),
    envDifferences: envDiff.rows.filter((r) => r.entry === 't1_T4_gap' && (r.fee === 'vip9' || r.fee === 'zero') && ['R1-R2', 'R3-R2', 'R3-R1', 'R3-R3sh2', 'R3-R3sh1'].includes(r.pair)),
    simulatedOverRealDislocations: Number(times[1]),
    r3WindowsWithoutAcceptance: { count: Number(none[1]), total: Number(none[2]) },
    ruleKey: 'mlfilter.dislocation.rule',
    readingKey: 'mlfilter.dislocation.reading',
    mechanismKey: 'mlfilter.dislocation.mechanism',
    warningKey: 'mlfilter.dislocation.warning',
  };
}

const PROGRAM_HEADER = ['Programa', 'Regla', 'Acción', 'op/ventana', 'VIP9 replay', 'cero replay', 'lp_rebate replay', 'PBO(edge)'];
const MECH_HEADER = ['Mecanismo', 'Base', 'Δ markout 5 s (bp)', 't', 'p RW', 'Veredicto en desarrollo'];
const ACTIONS = {
  'mercado, salida 30 s': { entry: 'market', entryTtlS: null, exit: 'market', holdS: 30 },
  'pasiva 5 s, salida pasiva 30 s': { entry: 'passive', entryTtlS: 5, exit: 'passive', holdS: 30 },
};
const MECH_VERDICT = { sobrevive: 'survives', 'rechazado (signo contrario)': 'rejected_opposite_sign', 'solo T5': 'only_T5' };
const MECH_IDS = ['M1', 'M3', 'M4_perp', 'M4_book', 'M2', 'M5', 'M6'];

function buildDiscovery(sources) {
  const track = TRACKS[3];
  const path = file(track, 'RESULTS.md');
  const doc = sources.markdown(path);
  const programs = doc.table({ heading: /^2\. Programas finales/, header: PROGRAM_HEADER });
  mustCount(`${path}: discovered programs`, programs.cells, 3);
  const rows = programs.cells.map((cells, i) => {
    if (cells[0] !== track.entries[i]) throw new Error(`${path}: program ${i + 1} is "${cells[0]}"`);
    const conditions = cells[1].split(' ∧ ').map((piece) => {
      const m = capture(piece, /^(\w+) ([<>]) (\S+)$/u, path, `a condition in "${piece}"`);
      return { feature: m[1], operator: m[2], threshold: parseNumber(m[3], 'es') };
    });
    const action = ACTIONS[cells[2]];
    if (!action) throw new Error(`${path}: unknown action "${cells[2]}"`);
    const ops = /^(\S+) acept\., (\S+) llenado$/.exec(cells[3]);
    return {
      entry: cells[0],
      base: BASES[i],
      conditions,
      action,
      acceptedPerWindow: parseNumber(ops ? ops[1] : cells[3], 'es'),
      filledPerWindow: ops ? parseNumber(ops[2], 'es') : null,
      developmentReplay: { vip9: parseEstimate(cells[4], 'es'), zeroFee: parseNumber(cells[5], 'es'), lpRebate: parseNumber(cells[6], 'es') },
      pboEdge: parseNumber(cells[7], 'es'),
      ruleKey: `mlfilter.program.${cells[0]}.rule`,
    };
  });

  const mech = doc.table({ heading: /^4\. Mecanismos/, header: MECH_HEADER });
  mustCount(`${path}: mechanisms`, mech.cells, MECH_IDS.length);
  const mechanisms = mech.cells.map((cells, i) => {
    const id = MECH_IDS[i];
    if (!cells[0].startsWith(`${id.slice(0, 2)} `)) throw new Error(`${path}: mechanism ${i + 1} is "${cells[0]}"`);
    const verdict = MECH_VERDICT[cells[5]];
    if (!verdict) throw new Error(`${path}: unknown verdict "${cells[5]}" for mechanism ${id}`);
    return {
      id,
      nameKey: `mlfilter.mechanism.${id}.name`,
      bases: cells[1].split(' / '),
      deltaMarkout5sBp: parseSlashList(cells[2], 'es'),
      tStatistic: parseSlashList(cells[3], 'es'),
      pRomanoWolf: cells[4].split(' / ').map((piece) => {
        const q = parseQuantity(piece, 'es');
        return { value: q.value, below: q.qualifier === 'lt' };
      }),
      verdict,
    };
  });
  return {
    programs: {
      source: [tableRef(path, programs.heading, PROGRAM_HEADER)],
      sample: 'development_replay_R2',
      windows: 97,
      unit: 'bp_clip_window',
      rows,
      readingKey: 'mlfilter.program.reading',
    },
    mechanisms: {
      source: [tableRef(path, mech.heading, MECH_HEADER), textRef(path, mech.heading, 'warning and passive execution')],
      sample: 'development',
      unit: 'bp',
      evaluatedOutOfSample: false,
      rows: mechanisms,
      warningKey: 'mlfilter.mechanism.warning',
      passiveKey: 'mlfilter.mechanism.passive',
      officialKey: 'mlfilter.mechanism.official',
    },
  };
}

const HA_HEADER = ['Base', 'Diferencia (bp)', 'IC 95 %', 'p bootstrap'];
const VERDICT_SPECS = [
  { track: TRACKS[1], heading: /^1\. Veredictos$/, header: ['Hipótesis', 'Estadístico (VIP9, R3 salvo que se indique)', 'IC 95 %', 'Veredicto'], ids: ['H1', 'H2a', 'H2b', 'H3', 'H4a', 'H4b', 'H5', 'H6'], predicted: null, verdict: 3 },
  {
    track: TRACKS[2],
    heading: /^1\. Veredictos de las hipótesis/,
    header: ['Hipótesis', 'Predicción preregistrada', 'Resultado (VIP9, R3 salvo que se indique)', 'Veredicto'],
    ids: ['H1', 'H2', 'H3', 'H4a', 'H4b', 'H4-fill', 'H5', 'H6'],
    predicted: 1,
    verdict: 3,
  },
  {
    track: TRACKS[3],
    heading: /^3\.1 Veredictos de las hipótesis/,
    header: ['Hipótesis', 'Predicción preregistrada', 'Resultado (VIP9, R3 salvo que se indique)', 'Veredicto'],
    ids: ['H1-T3', 'H1-T4', 'H1-T5', 'H2-T3', 'H2-T4', 'H2-T5', 'H3', 'H5-T3', 'H5-T5', 'H4', 'H6'],
    predicted: 1,
    verdict: 3,
  },
];

function classifyVerdict(text, where) {
  if (/^la primera no se cumple y la segunda sí/.test(text)) return 'mixed';
  if (/^no se confirma/.test(text)) return /; sí para |se confirma en R3/.test(text) ? 'mixed' : 'not_confirmed';
  if (/^confirmada/.test(text)) return 'confirmed';
  if (/^no se cumple/.test(text)) return 'does_not_hold';
  if (/^se cumple/.test(text)) return 'holds';
  if (/^por debajo de lo previsto/.test(text)) return 'below_expected';
  throw new Error(`${where}: unrecognised verdict "${text}"`);
}

function asPredicted(verdictText, verdict, prediction) {
  if (/como se predijo/.test(verdictText)) return true;
  if (prediction === null || verdict === 'mixed') return null;
  const expectedPositive = !/^(no|NO) se (confirma|cumple)/.test(prediction);
  const positive = verdict === 'confirmed' || verdict === 'holds';
  return expectedPositive === positive;
}

function buildHypotheses(sources, delta) {
  const rows = [];
  const refs = [];
  // track0: one table for H-a and prose for H-b.
  const path0 = file(TRACKS[0], 'RESULTS.md');
  const doc0 = sources.markdown(path0);
  const ha = doc0.table({ heading: /^4\. Hipótesis/, header: HA_HEADER });
  mustCount(`${path0}: rows of the H-a table`, ha.cells, 3);
  ha.cells.forEach((cells, i) => {
    const d = delta.rows.find((r) => r.entry === `t0_${BASES[i]}` && r.versus === 'unfiltered' && r.env === 'R3' && r.fee === 'vip9');
    const ci = parseInterval(cells[2], 'es');
    const p = parseQuantity(cells[3], 'es');
    if (cells[0] !== BASES[i] || !agrees(parseNumber(cells[1], 'es'), d.difference.value, 1) || !agrees(ci[0], d.difference.ci95[0], 1) || !agrees(ci[1], d.difference.ci95[1], 1) || p.qualifier !== 'lt' || d.pAtMostZero !== 0) {
      throw new Error(`cross-check failed: ${path0} H-a row of ${BASES[i]} against tab_delta.csv`);
    }
  });
  const text0 = plain(doc0.text(/^4\. Hipótesis/));
  capture(text0, /Tras Holm \(α = 0,05, 3 contrastes\): confirmada en las tres bases, como se predijo\./, path0, 'the verdict of H-a');
  capture(text0, /la PnL es 0 con IC \[0; 0\], así que no se confirma en ninguna base, como se predijo\./, path0, 'the verdict of H-b');
  refs.push(tableRef(path0, ha.heading, HA_HEADER), textRef(path0, ha.heading));
  rows.push(
    { track: 'track0', id: 'H-a', verdict: 'confirmed', asPredicted: true, descriptive: false },
    { track: 'track0', id: 'H-b', verdict: 'not_confirmed', asPredicted: true, descriptive: false },
  );
  for (const spec of VERDICT_SPECS) {
    const path = file(spec.track, 'RESULTS.md');
    const table = sources.markdown(path).table({ heading: spec.heading, header: spec.header });
    mustCount(`${path}: rows of the verdict table`, table.cells, spec.ids.length);
    refs.push(tableRef(path, table.heading, spec.header));
    table.cells.forEach((cells, i) => {
      const id = spec.ids[i];
      const label = id === 'H4-fill' ? 'H4, llenado pasivo' : id === 'H3' && spec.track.id === 'track3' ? 'H3-T3/T4/T5' : id;
      if (!cells[0].startsWith(label)) throw new Error(`${path}: row ${i + 1} of the verdict table is "${cells[0].slice(0, 30)}…", expected ${label}`);
      const verdict = classifyVerdict(cells[spec.verdict], path);
      rows.push({
        track: spec.track.id,
        id,
        verdict,
        asPredicted: asPredicted(cells[spec.verdict], verdict, spec.predicted === null ? null : cells[spec.predicted]),
        descriptive: /descriptiv/.test(cells[0]) || /descriptiv/.test(cells[spec.verdict]) || id === 'H4-fill',
      });
    });
  }
  return {
    source: refs,
    rows: rows.map((r) => ({ ...r, statementKey: `mlfilter.hypothesis.${r.track}.${r.id}` })),
    verdictLabelKeys: Object.fromEntries(['confirmed', 'not_confirmed', 'holds', 'does_not_hold', 'mixed', 'below_expected'].map((v) => [v, `common.verdict.${v}`])),
    successKey: 'mlfilter.hypothesis.success',
  };
}

export function buildMlfilter(sources) {
  const entries = buildEntries(sources);
  const pnl = buildPnl(sources, entries);
  const delta = buildDelta(sources);
  const envDiff = buildEnvDiff(sources);
  const acceptance = buildAcceptance(sources);
  const costs = buildCosts(sources);
  const grossEdge = buildGrossEdge(sources, entries, costs);
  const discovery = buildDiscovery(sources);
  return {
    schema: 'marketlab-results/mlfilter/1',
    meta: buildMeta(sources, entries),
    summary: buildSummary(sources, pnl, delta, grossEdge),
    costs,
    grossEdge,
    topQuantile: buildTopQuantile(sources, costs),
    pnl,
    delta,
    acceptance,
    envDiff,
    concordance: buildConcordance(sources),
    dislocation: buildDislocation(sources, entries, pnl, acceptance, envDiff, grossEdge),
    programs: discovery.programs,
    mechanisms: discovery.mechanisms,
    hypotheses: buildHypotheses(sources, delta),
  };
}

// ---------------------------------------------------------------------------------------------------------------------

const src = t.arr(t.ref('SourceRef'));
const E = t.ref('Estimate');
const fee = t.ref('FeeId');
const env = t.ref('EnvId');
const trackId = t.lit('track0', 'track1', 'track2', 'track3');
const trackOrBase = t.lit('track0', 'track1', 'track2', 'track3', 'unfiltered');
const base = t.lit('T3', 'T4', 'T5');
const periodWindows = t.obj({ period: t.obj({ from: t.str, to: t.str }), windows: t.int });

export const mlfilterDefs = {
  MlfilterEntry: {
    doc: 'An entry of the official evaluation: a filter on one base signal, or the unfiltered base itself.',
    type: t.obj({
      id: t.str,
      track: trackOrBase,
      base,
      role: t.lit('main', 'probe', 'ablation', 'unfiltered'),
      filterParams: t.rec(t.scalar),
      nameKey: t.key,
      descriptionKey: t.key,
    }),
  },
  MlfilterPnlRow: {
    doc: 'Mean net P&L of an entry in one environment with one fee table.',
    type: t.obj({ entry: t.str, track: trackOrBase, base, env, fee, pnl: E, windows: t.int }),
  },
  MlfilterDeltaRow: {
    doc: 'Paired difference of an entry against the unfiltered base or against track0 (always abstain).',
    type: t.obj({ entry: t.str, track: trackId, versus: t.lit('unfiltered', 'track0'), versusEntry: t.str, env, fee, difference: E, pAtMostZero: t.num }),
  },
  MlfilterEnvDiffRow: {
    doc: 'Paired difference of one entry between two environments (a − b).',
    type: t.obj({ entry: t.str, track: trackId, pair: t.str, a: env, b: env, fee, difference: E, pAtMostZero: t.num, pAtLeastZero: t.num }),
  },
  MlfilterAcceptRow: {
    doc: 'Activity of a filter per window: events seen, events accepted and passive entries with their fill rate.',
    type: t.obj({
      entry: t.str,
      track: trackId,
      env,
      eventsPerWindow: t.num,
      acceptedPerWindow: t.num,
      acceptRate: t.num,
      meanSize: t.nullable(t.num),
      managedPerWindow: t.num,
      passiveEntriesPerWindow: t.num,
      passiveEntryFill: t.nullable(t.num),
      convertedPerWindow: t.num,
      windowsBasis: t.lit('all_windows', 'verification_windows'),
    }),
  },
  MlfilterBlock: {
    doc: 'Signal filtering with machine learning: why abstaining is the best policy with real fees.',
    type: t.obj({
      schema: t.lit('marketlab-results/mlfilter/1'),
      meta: t.obj({
        source: src,
        questionKey: t.key,
        designKey: t.key,
        disciplineKey: t.key,
        bases: t.arr(base),
        environments: t.arr(env),
        fees: t.arr(fee),
        primaryFee: fee,
        unit: t.ref('UnitId'),
        development: periodWindows,
        evaluation: periodWindows,
        bootstrap: t.obj({ replicas: t.int, seed: t.int, unit: t.lit('day') }),
        tracks: t.arr(
          t.obj({
            id: trackId,
            directory: t.str,
            entries: t.arr(t.str),
            preregistrationSha256: t.str,
            nameKey: t.key,
            methodKey: t.key,
            resultKey: t.key,
            mechanismKey: t.key,
          }),
        ),
        entries: t.arr(t.ref('MlfilterEntry')),
        neverTradesShortcut: t.obj({
          entries: t.arr(t.str),
          r3SessionsVerified: t.int,
          r3SessionsIdenticalToShadow: t.int,
          windowsSubstitutedPerEntry: t.int,
          textKey: t.key,
        }),
      }),
      summary: t.obj({
        source: src,
        fee,
        env,
        unit: t.ref('UnitId'),
        rows: t.arr(
          t.obj({
            id: t.str,
            track: trackId,
            entries: t.arr(t.str),
            pnlR3Vip9: t.arr(t.obj({ entry: t.str, pnl: E })),
            approximatelyZero: t.bool,
            bestEntryKey: t.key,
            readingKey: t.key,
          }),
        ),
        conclusionKeys: t.arr(t.key),
        headlineKey: t.key,
      }),
      costs: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        roundTrip: t.arr(t.obj({ fee, takerTaker: t.nullable(t.num), makerTaker: t.nullable(t.num), makerMaker: t.num })),
        vip9SpotTakerBp: t.num,
        development: t.obj({ grossPerTradeBp: t.ref('Interval'), probabilityNetPositivePercent: t.ref('Interval') }),
        readingKey: t.key,
      }),
      grossEdge: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        definitionKey: t.key,
        rows: t.arr(t.obj({ entry: t.str, track: trackId, base, env, grossPerTrade: t.nullable(E), tradesPerWindow: t.num })),
        bases: t.arr(t.obj({ base, env, grossPerTrade: E, tradesPerWindow: t.num })),
        largestGrossPerTrade: t.num,
        vip9RoundTripTakerBp: t.num,
        readingKey: t.key,
      }),
      topQuantile: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        sample: t.lit('development_cross_validation'),
        rows: t.arr(t.obj({ base, meanGross: t.num, top10Percent: t.num, top1Percent: t.num, top0_1Percent: t.num, spearmanPredictedVsGross: t.num })),
        largestTopQuantile: t.num,
        vip9RoundTripTakerBp: t.num,
        probabilityAboveCostPercent: t.ref('Interval'),
        passiveFillWithin5s: t.arr(t.obj({ env, T3: t.num, T5: t.num })),
        definitionKey: t.key,
        readingKey: t.key,
        passiveKey: t.key,
      }),
      pnl: t.obj({ source: src, unit: t.ref('UnitId'), rows: t.arr(t.ref('MlfilterPnlRow')), readingKey: t.key, opportunityCostKey: t.key }),
      delta: t.obj({ source: src, unit: t.ref('UnitId'), paired: t.bool, rows: t.arr(t.ref('MlfilterDeltaRow')), readingKey: t.key }),
      acceptance: t.obj({
        source: src,
        rateUnit: t.ref('UnitId'),
        rows: t.arr(t.ref('MlfilterAcceptRow')),
        passiveFill: t.obj({
          environments: t.arr(env),
          byEntry: t.arr(
            t.obj({
              entry: t.str,
              publishedPercent: t.obj({ R1: t.num, R2: t.num, R3: t.num }),
              fraction: t.obj({ R1: t.num, R2: t.num, R3sh1: t.num, R3sh2: t.num, R3: t.num }),
              passiveEntriesPerWindow: t.obj({ R1: t.num, R2: t.num, R3: t.num }),
            }),
          ),
          readingKey: t.key,
        }),
        readingKey: t.key,
      }),
      envDiff: t.obj({ source: src, unit: t.ref('UnitId'), paired: t.bool, rows: t.arr(t.ref('MlfilterEnvDiffRow')), readingKey: t.key }),
      concordance: t.obj({
        source: src,
        unit: t.ref('UnitId'),
        rows: t.arr(t.obj({ track: trackId, fee, pair: t.str, a: env, b: env, entries: t.int, spearman: E, kendallB: E })),
        readingKey: t.key,
      }),
      dislocation: t.obj({
        source: src,
        entry: t.str,
        base,
        thresholdBp: t.num,
        holdS: t.num,
        byEnv: t.arr(
          t.obj({
            env,
            market: t.lit('real', 'simulated'),
            pnlVip9: E,
            pnlZeroFee: E,
            eventsPerWindow: t.num,
            acceptedPerWindow: t.num,
            acceptRate: t.num,
            grossPerTrade: t.nullable(E),
            baseGrossPerTrade: E,
          }),
        ),
        envDifferences: t.arr(t.ref('MlfilterEnvDiffRow')),
        simulatedOverRealDislocations: t.num,
        r3WindowsWithoutAcceptance: t.ref('Count'),
        ruleKey: t.key,
        readingKey: t.key,
        mechanismKey: t.key,
        warningKey: t.key,
      }),
      programs: t.obj({
        source: src,
        sample: t.lit('development_replay_R2'),
        windows: t.int,
        unit: t.ref('UnitId'),
        rows: t.arr(
          t.obj({
            entry: t.str,
            base,
            conditions: t.arr(t.obj({ feature: t.str, operator: t.lit('<', '>'), threshold: t.num })),
            action: t.obj({ entry: t.lit('market', 'passive'), entryTtlS: t.nullable(t.num), exit: t.lit('market', 'passive'), holdS: t.num }),
            acceptedPerWindow: t.num,
            filledPerWindow: t.nullable(t.num),
            developmentReplay: t.obj({ vip9: E, zeroFee: t.num, lpRebate: t.num }),
            pboEdge: t.num,
            ruleKey: t.key,
          }),
        ),
        readingKey: t.key,
      }),
      mechanisms: t.obj({
        source: src,
        sample: t.lit('development'),
        unit: t.ref('UnitId'),
        evaluatedOutOfSample: t.bool,
        rows: t.arr(
          t.obj({
            id: t.str,
            nameKey: t.key,
            bases: t.arr(base),
            deltaMarkout5sBp: t.arr(t.num),
            tStatistic: t.arr(t.num),
            pRomanoWolf: t.arr(t.obj({ value: t.num, below: t.bool })),
            verdict: t.lit('survives', 'rejected_opposite_sign', 'only_T5'),
          }),
        ),
        warningKey: t.key,
        passiveKey: t.key,
        officialKey: t.key,
      }),
      hypotheses: t.obj({
        source: src,
        rows: t.arr(
          t.obj({
            track: trackId,
            id: t.str,
            verdict: t.lit('confirmed', 'not_confirmed', 'holds', 'does_not_hold', 'mixed', 'below_expected'),
            asPredicted: t.nullable(t.bool),
            descriptive: t.bool,
            statementKey: t.key,
          }),
        ),
        verdictLabelKeys: t.rec(t.key),
        successKey: t.key,
      }),
    }),
  },
};

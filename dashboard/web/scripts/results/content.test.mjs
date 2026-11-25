// The bilingual content: explanatory texts of the result blocks, glossary and panel help.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { UNITS } from './blocks/common.mjs';
import { buildAll, DEFAULT_REPO } from './extract.mjs';
import { bannedWords, checkDictionaries, checkFiguresAgainstSources, citedPlaces, checkGlossarySources, numbersIn, sameSignificantFigures } from './lib/content-check.mjs';
import { MarkdownDoc } from './lib/markdown.mjs';

const CONTENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/content');
const read = (name) => readFileSync(path.join(CONTENT, name), 'utf8');
const load = (name) => JSON.parse(read(name));
const readSource = (file) => readFileSync(path.join(DEFAULT_REPO, file), 'utf8');
const built = buildAll();

const FILES = ['results.es.json', 'results.en.json', 'results.refs.json', 'glossary.es.json', 'glossary.en.json', 'glossary.refs.json', 'panel-help.es.json', 'panel-help.en.json'];

/** Every text of a content file, for checks that apply to all of them. */
function allTexts(lang) {
  const glossary = load(`glossary.${lang}.json`).terms.flatMap((term) => [term.term, term.definition]);
  const help = Object.values(load(`panel-help.${lang}.json`).panels).flatMap((panel) => [panel.title, panel.what, panel.how, panel.units, panel.note ?? '']);
  return [...Object.values(load(`results.${lang}.json`)), ...glossary, ...help];
}

/** Every panel of the plan: the panels of the market, laboratory and comparison screens and the common layers. */
const PANELS = [
  'ladder', 'depth-curve', 'heatmap', 'tape', 'price', 'spread', 'perp-spot', 'flow-by-agent', 'inventory-pnl', 'latency',
  'study-vpin', 'study-book-imbalance', 'study-resilience', 'study-order-trade-ratio', 'study-ti', 'study-ofi', 'study-volatility', 'study-depth', 'study-mid-v',
  'alerts', 'desk', 'parameters', 'injections', 'ab-compare', 'real-vs-sim', 'studies-strip', 'timeline', 'impact', 'sessions',
  'sessions-detail', 'sessions-new', 'book-focus', 'rewinder', 'market-drawer', 'lab-timeline', 'lab-studies',
  // The columns and the comparison of «Real frente a simulado».
  'compare-real', 'compare-sim', 'compare-measures',
  // The blocks of the results screens (Validación, Cruce R1/R2/R3, Filtrado).
  'res-validation-criteria', 'res-validation-pass-through', 'res-validation-real-vs-model', 'res-validation-claims',
  'res-validation-moments', 'res-validation-horizon', 'res-validation-segments', 'res-validation-segment-detail',
  'res-validation-use-for',
  'res-validation-not-for', 'res-crossover-rankings', 'res-crossover-hypotheses', 'res-crossover-concordance',
  'res-crossover-pnl', 'res-crossover-decomposition', 'res-crossover-turnover', 'res-crossover-execution',
  'res-crossover-latency', 'res-crossover-conclusions', 'res-filter-gross-edge', 'res-filter-top-quantile',
  'res-filter-net-pnl', 'res-filter-improvement', 'res-filter-passive-fill', 'res-filter-dislocation',
  'res-filter-summary',
];
const CATEGORIES = ['model', 'validation', 'phase2', 'studies', 'market'];

// --- the figure reader ----------------------------------------------------------------------------------------------------

test('figures are read in the convention of each language and identifiers are left out', () => {
  assert.deepEqual(numbersIn('ρ(R2, R3) = 0,941 [0,931; 0,963]; Δ(P2) = −123 pb; 3 647 trabajos; 95 %', 'es'), [-123, 0.931, 0.941, 0.963, 95, 3647]);
  assert.deepEqual(numbersIn('ρ(R2, R3) = 0.941 [0.931, 0.963]; Δ(P2) = −123 bp; 3,647 jobs; 95 %', 'en'), [-123, 0.931, 0.941, 0.963, 95, 3647]);
  assert.deepEqual(numbersIn('3 647 y 10 000', 'es'), [3647, 10000]);
  assert.deepEqual(numbersIn('F0-1, sign_acf_10_100, t1_T4_gap, v1.0, R3sh2 and 12Z carry no figures', 'en'), []);
  assert.deepEqual(numbersIn('rangos 1,3–2 h y 0,5–1 pb; el 5.º', 'es'), [0.5, 1, 1.3, 2, 5]);
  assert.deepEqual(numbersIn('ranges 1.3–2 h and 0.5–1 bp; the 5th', 'en'), [0.5, 1, 1.3, 2, 5]);
  assert.ok(sameSignificantFigures('8 ventanas de 6 h con 0,44 y 83', 'eight six-hour windows with 0.44 and 83'));
  assert.ok(!sameSignificantFigures('con 0,44 y 83', 'with 0.45 and 83'));
});

test('the pair check reports missing keys, empty texts, different figures and company names', () => {
  const es = { a: 'vale 0,5 pb', b: 'texto', c: 'sin pareja', d: '', e: 'como en Binance' };
  const en = { a: 'worth 0.6 bp', b: 'text', d: 'empty in Spanish', e: 'as on the exchange', f: 'unpaired' };
  assert.deepEqual(checkDictionaries(es, en, ['a', 'b', 'c', 'd', 'e', 'g']), [
    'c: missing in English',
    'f: missing in Spanish',
    'g: expected key without text',
    'a: figures differ: es [0.5] en [0.6]',
    'd: empty text in es',
    'e: banned name /binance/i in es',
  ]);
});

// --- files ----------------------------------------------------------------------------------------------------------------

test('the content files are well-formed JSON with a stable layout', () => {
  for (const name of FILES) {
    assert.ok(existsSync(path.join(CONTENT, name)), `${name} is missing`);
    const text = read(name);
    assert.doesNotMatch(text, /^﻿|\r|\t/, `${name}: byte-order mark, carriage return or tab`);
    assert.ok(text === `${JSON.stringify(JSON.parse(text), null, 2)}\n`, `${name}: not written as JSON.stringify(value, null, 2) plus a newline`);
  }
});

// --- explanatory texts of the result blocks ---------------------------------------------------------------------------------

test('result texts: exactly the keys the blocks refer to, in both languages, with the same figures', () => {
  const expected = new Set(UNITS.map((unit) => `common.unit.${unit}`));
  for (const keys of Object.values(built.keys)) for (const key of keys) expected.add(key);
  assert.equal(expected.size, 527);
  const es = load('results.es.json');
  const en = load('results.en.json');
  assert.deepEqual(Object.keys(en), Object.keys(es), 'same keys in the same order');
  assert.deepEqual(checkDictionaries(es, en, expected), []);
  for (const unit of UNITS) assert.ok(`common.unit.${unit}` in es, `label of the unit ${unit}`);
});

test('result texts: every text cites a published document and a section that exist', () => {
  const es = load('results.es.json');
  const refs = load('results.refs.json');
  assert.deepEqual(Object.keys(refs), Object.keys(es), 'one reference per text, in the same order');
  const headings = new Map();
  const clean = (title) => title.replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim();
  const headingsOf = (file) => {
    if (!headings.has(file)) headings.set(file, new Set(new MarkdownDoc(readSource(file), file).headings.map((h) => clean(h.title))));
    return headings.get(file);
  };
  const problems = [];
  for (const [key, ref] of Object.entries(refs)) {
    const extra = Object.keys(ref).filter((name) => !['file', 'heading', 'also', 'derived'].includes(name));
    if (extra.length > 0 || !('file' in ref) || !('heading' in ref)) problems.push(`${key}: a reference is { file, heading, also?, derived? }`);
    if (ref.file === null) {
      if (ref.heading !== null || ref.also || ref.derived) problems.push(`${key}: a reference without file cannot carry heading, also or derived`);
      continue;
    }
    for (const item of ref.also ?? []) {
      if (typeof item !== 'string' && (typeof item?.file !== 'string' || typeof item?.heading !== 'string' || Object.keys(item).length !== 2)) {
        problems.push(`${key}: an item of also is a file or { file, heading }`);
      }
    }
    for (const { file, heading } of citedPlaces(ref)) {
      if (!/^(docs|scripts\/figures\/data)\//.test(file)) problems.push(`${key}: ${file} is not a published result`);
      else if (!(file in built.lock.files)) problems.push(`${key}: ${file} is not in SOURCES.lock.json`);
      if (heading !== null && file.endsWith('.md') && file in built.lock.files && !headingsOf(file).has(clean(heading))) {
        problems.push(`${key}: ${file} has no heading "${heading}"`);
      }
      if (heading !== null && !file.endsWith('.md')) problems.push(`${key}: only Markdown documents have headings`);
    }
    // A figure declared as arithmetic on published ones must still be in the text.
    const inText = new Set(numbersIn(es[key] ?? '', 'es').map((n) => Math.abs(n)));
    for (const n of ref.derived ?? []) if (!inText.has(Math.abs(n))) problems.push(`${key}: derived figure ${n} is not in the text`);
  }
  assert.deepEqual(problems, []);
});

test('result texts: every figure is written in the section of the document the text cites', () => {
  const sectionOf = (text, file, heading) => {
    const doc = new MarkdownDoc(text, file);
    const section = doc.section(heading);
    return doc.lines.slice(section.start - 1, section.end).join('\n');
  };
  assert.deepEqual(checkFiguresAgainstSources(load('results.es.json'), load('results.refs.json'), readSource, sectionOf), []);
});

test('result texts: a figure of a cited CSV table counts only at the precision the text writes it', () => {
  const csv = 'entry,fill\nx,0.002308637782197976\ny,0.446763158708962\nz,0.00997152474537672\n';
  const refs = { a: { file: 't.csv', heading: null } };
  const check = (text) => checkFiguresAgainstSources({ a: text }, refs, () => csv);
  assert.deepEqual(check('pasa del 44,7 % al 1,00 % y al 0,23 %'), []);
  assert.deepEqual(check('pasa del 44,68 % al 0,231 %'), []);
  assert.equal(check('pasa del 44,8 % al 0,24 %').length, 1);
  assert.equal(check('pasa al 1,0 %').length, 0, 'one decimal of 0.997 % is 1.0 %');
  assert.equal(check('pasa al 0,996 %').length, 1);
});

test('result texts: a figure outside the cited section is reported', () => {
  const doc = '# A\n\nvale 0,941\n\n# B\n\nvale 0,328\n';
  const sectionOf = (text, file, heading) => {
    const d = new MarkdownDoc(text, file);
    const section = d.section(heading);
    return d.lines.slice(section.start - 1, section.end).join('\n');
  };
  const check = (ref) => checkFiguresAgainstSources({ a: 'ρ = 0,941 y 0,328' }, { a: ref }, () => doc, sectionOf);
  assert.equal(check({ file: 'docs/fase2/x.md', heading: 'A' }).length, 1);
  assert.deepEqual(check({ file: 'docs/fase2/x.md', heading: 'A', also: [{ file: 'docs/fase2/x.md', heading: 'B' }] }), []);
  assert.deepEqual(check({ file: 'docs/fase2/x.md', heading: null }), []);
});

test('result texts: the labels of an enumeration cover its values', () => {
  const es = load('results.es.json');
  const { validation, xover, mlfilter } = built.blocks;
  for (const row of validation.claims.rows) assert.ok(`common.judgement.${row.judgement}` in es, row.judgement);
  for (const row of validation.thetaHat.rows) assert.ok(`common.reading.${row.reading}` in es, row.reading);
  for (const row of [...xover.verdicts.hypotheses, ...xover.verdicts.twoLeg, ...mlfilter.hypotheses.rows]) assert.ok(`common.verdict.${row.verdict}` in es, row.verdict);
  for (const env of ['R1', 'R2', 'R2lo', 'R2hi', 'R3sh1', 'R3sh2', 'R3']) assert.ok(`common.env.${env}.name` in es && `common.env.${env}.definition` in es, env);
  for (const fee of ['retail', 'vip9', 'lp_rebate', 'zero']) assert.ok(`common.fee.${fee}.name` in es && `common.fee.${fee}.description` in es, fee);
  for (const strategy of xover.meta.full) assert.ok(`xover.strategy.${strategy}.name` in es && `xover.strategy.${strategy}.description` in es, strategy);
  for (const entry of mlfilter.meta.entries) assert.ok(Object.keys(es).some((key) => key.startsWith('mlfilter.entry.') && key.endsWith('.name') && key.includes(entry.id)), entry.id);
});

// --- glossary -------------------------------------------------------------------------------------------------------------

test('glossary: same terms in both languages, valid cross-references, no empty text', () => {
  const es = load('glossary.es.json');
  const en = load('glossary.en.json');
  for (const [lang, file] of [['es', es], ['en', en]]) {
    assert.deepEqual(Object.keys(file), ['schema', 'language', 'categories', 'terms'], lang);
    assert.equal(file.schema, 'marketlab-glossary/1');
    assert.equal(file.language, lang);
    assert.deepEqual(Object.keys(file.categories), CATEGORIES, lang);
    for (const label of Object.values(file.categories)) assert.ok(typeof label === 'string' && label.trim() !== '', lang);
  }
  assert.ok(es.terms.length >= 85 && es.terms.length <= 110, `${es.terms.length} terms`);
  assert.equal(en.terms.length, es.terms.length);
  const ids = es.terms.map((term) => term.id);
  assert.equal(new Set(ids).size, ids.length, 'unique ids');
  assert.deepEqual(en.terms.map((term) => term.id), ids, 'same ids in the same order');
  const problems = [];
  es.terms.forEach((term, i) => {
    const other = en.terms[i];
    for (const [lang, t] of [['es', term], ['en', other]]) {
      if (Object.keys(t).join() !== 'id,term,definition,category,see') problems.push(`${t.id}: fields in ${lang}`);
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(t.id)) problems.push(`${t.id}: identifier`);
      for (const field of ['term', 'definition']) {
        const text = t[field];
        if (typeof text !== 'string' || text.trim() === '' || text !== text.trim() || /\s{2,}/.test(text)) problems.push(`${t.id}: ${field} in ${lang}`);
        else for (const word of bannedWords(text)) problems.push(`${t.id}: ${field} in ${lang} names ${word}`);
      }
      if (!CATEGORIES.includes(t.category)) problems.push(`${t.id}: category in ${lang}`);
      if (!Array.isArray(t.see) || t.see.length === 0) problems.push(`${t.id}: see in ${lang}`);
      else for (const ref of t.see) if (!ids.includes(ref) || ref === t.id) problems.push(`${t.id}: see "${ref}" in ${lang}`);
      if (new Set(t.see).size !== t.see.length) problems.push(`${t.id}: repeated see in ${lang}`);
    }
    if (term.category !== other.category) problems.push(`${term.id}: category differs between languages`);
    if (term.see.join() !== other.see.join()) problems.push(`${term.id}: see differs between languages`);
    if (!sameSignificantFigures(term.definition, other.definition)) {
      problems.push(`${term.id}: figures differ: es [${numbersIn(term.definition, 'es')}] en [${numbersIn(other.definition, 'en')}]`);
    }
  });
  assert.deepEqual(problems, []);
  for (const category of CATEGORIES) assert.ok(es.terms.filter((term) => term.category === category).length >= 8, category);
});

test('glossary and panel help: Spanish writes "pb" and a decimal comma, English "bp" and a decimal point', () => {
  // Model versions are written "v1.0" and "v1.1" in both languages: they are not decimals.
  const withoutVersions = (text) => text.replace(/\bv1\.[01]\b/g, 'v');
  const glossary = (file) => withoutVersions(file.terms.map((term) => `${term.term} ${term.definition}`).join('\n'));
  const help = (file) => withoutVersions(Object.values(file.panels).map((panel) => [panel.title, panel.what, panel.how, panel.units, panel.note ?? ''].join(' ')).join('\n'));
  for (const text of [glossary(load('glossary.es.json')), help(load('panel-help.es.json'))]) assert.doesNotMatch(text, /\d bp\b|\d\.\d/);
  for (const text of [glossary(load('glossary.en.json')), help(load('panel-help.en.json'))]) assert.doesNotMatch(text, /\d pb\b|\d,\d(?!\d\d)/);
});

test('glossary: every figure of a definition has a registered source that states it', () => {
  const terms = load('glossary.es.json').terms;
  const refs = load('glossary.refs.json');
  assert.deepEqual(checkGlossarySources(terms, refs, readSource), []);
  const problems = [];
  for (const [id, ref] of Object.entries(refs)) {
    for (const source of ref.sources) if (!(source.file in built.lock.files)) problems.push(`${id}: ${source.file} is not in SOURCES.lock.json`);
  }
  assert.deepEqual(problems, []);
  // The figures that come from the configuration or the code of the model, each with its file and key.
  const fromCode = Object.entries(refs).flatMap(([id, ref]) => ref.sources.filter((source) => 'key' in source).map((source) => `${id}: ${source.file} ${source.key}`));
  assert.deepEqual(fromCode, [
    'fundamentalist: configs/c99h1/c99h1.yaml population[name=fund].params.threshold_bps',
    'tape-follower: crates/marketlab-c99h1/src/tape_follower.rs m_small',
    'midema-anchor: configs/c99h1/c99h1.yaml.ext.yaml groups.mm.mid_half_life_ms',
    'dead-band: configs/c99h1/c99h1.yaml.ext.yaml groups.mm.D_ticks_median',
    'intensity-coupling: scripts/make_intensity.py --window-s',
    'intensity-coupling: configs/c99h1/c99h1.yaml population[name=zi|noise|qj].params.intensity_coupling',
  ]);
  // The check itself: a figure that the cited file does not state is reported, and so is a quote that is not there.
  const term = { id: 'dead-band', term: 'Banda muerta', definition: 'Mediana de 350 ticks.' };
  const quote = { file: 'configs/c99h1/c99h1.yaml.ext.yaml', key: 'groups.mm.D_ticks_median', quote: 'D_ticks_median: 300' };
  assert.deepEqual(checkGlossarySources([term], { 'dead-band': { sources: [quote] } }, readSource), ['dead-band: figures without a registered source: 350']);
  assert.deepEqual(checkGlossarySources([term], { 'dead-band': { sources: [{ ...quote, quote: 'D_ticks_median: 350' }] } }, readSource), [
    'dead-band: configs/c99h1/c99h1.yaml.ext.yaml does not contain "D_ticks_median: 350"',
    'dead-band: figures without a registered source: 350',
  ]);
});

// --- conventions and statements that follow the documents ---------------------------------------------------------------------

test('Spanish numbers: narrow no-break space between thousands, four-digit numbers ungrouped, decimal comma', () => {
  const problems = [];
  for (const text of allTexts('es')) {
    if (/[\u00a0\u2009]/u.test(text)) problems.push(`no-break or thin space: ${text.slice(0, 60)}`);
    if (/(?<![\d,])\d{1,3} \d{3}(?!\d)/u.test(text)) problems.push(`thousands with a plain space: ${text.slice(0, 60)}`);
    if (/(?<![\d\u202f])\d\u202f\d{3}(?![\u202f\d])/u.test(text)) problems.push(`four-digit number grouped: ${text.slice(0, 60)}`);
    if (/\u202f/u.test(text.replace(/(?<=\d)\u202f(?=\d{3}(?!\d))/gu, ''))) problems.push(`narrow no-break space outside a number: ${text.slice(0, 60)}`);
  }
  for (const text of allTexts('en')) if (/[\u202f\u00a0\u2009]/u.test(text)) problems.push(`special space in English: ${text.slice(0, 60)}`);
  assert.deepEqual(problems, []);
  assert.match(load('results.es.json')['xover.latencyAnnex.reading'], /32\u202f060 frente a 35\u202f788/u);
  assert.match(load('results.es.json')['xover.hypothesis.H4.note'], /un rango de 8670 pb/);
});

test('the passive fill of the texts is the one of tab_accept.csv, by entry and environment', () => {
  const { rows, passiveFill } = built.blocks.mlfilter.acceptance;
  const percent = (entry, env, lang) => {
    // As the screen writes it: two decimals below 2 %, one above (44.7 %, 1.00 %, 0.23 %).
    const fill = 100 * rows.find((r) => r.entry === entry && r.env === env).passiveEntryFill;
    const value = fill.toFixed(fill < 2 ? 2 : 1);
    return `${lang === 'es' ? value.replace('.', ',') : value} %`.replace(/[.]/g, '\\.');
  };
  assert.deepEqual(passiveFill.byEntry.map((e) => e.entry), ['t2_T5_x', 't2_T5_r1', 't3_T4']);
  for (const lang of ['es', 'en']) {
    const texts = load(`results.${lang}.json`);
    for (const key of ['mlfilter.acceptance.passiveFill', 'mlfilter.conclusion.3']) {
      for (const { entry } of passiveFill.byEntry) {
        const sequence = new RegExp(`${entry}[^;]*?${percent(entry, 'R1', lang)}[^;]*?${percent(entry, 'R2', lang)}[^;]*?${percent(entry, 'R3', lang)}`, 'u');
        assert.match(texts[key], sequence, `${key} (${lang}): ${entry} from R1 to R2 to R3`);
      }
    }
  }
});

test('no text keeps a statement the documents no longer make', () => {
  for (const lang of ['es', 'en']) {
    for (const text of allTexts(lang)) {
      assert.doesNotMatch(text, /45–78|0[,.]2–27/u); // the passive fill is given by entry, not as a range
      assert.doesNotMatch(text, /1[,.]3 (y|and) 2 h/u); // the time for the study's VPIN to be defined
      assert.doesNotMatch(text, /Todas las estrategias titulares pierden|Every headline strategy loses/u);
    }
  }
  const es = load('results.es.json');
  assert.match(es['xover.rankings.reading'], /^Ninguna estrategia titular gana con VIP9 en ningún entorno: todas pierden, salvo T2, que no opera en R3 ni en sus sombras \(0 pb\)\./);
  assert.match(es['xover.pnl.reading'], /M1 en R1 y M3a en R3 \(\+3,5 pb, IC \[−22,3; 29,0\], indistinguible de cero\)/u);
  assert.match(es['xover.decomposition.response.reading'], /1136 de 1886 pb, ambos sobre las 20 ventanas de la columna «tiny»; sobre las 83 ventanas el término es 2233 pb/u);
  assert.match(es['xover.prediction.D2.statement'], /puestos ganados = rango\(P2, R2\) − rango\(P2, R3\) > 0/u);
  assert.match(es['validation.thetaHat.parametersNote'], /5 parámetros están en una frontera o junto a ella/);
  // The study's VPIN: up to about 1.6 h in simulation, as the pre-registration states (less in busier windows).
  const glossary = load('glossary.es.json').terms.find((term) => term.id === 'warm-up').definition;
  const help = load('panel-help.es.json').panels;
  for (const text of [glossary, help['study-vpin'].note, help['studies-strip'].note]) assert.match(text, /hasta unas 1,6 h/);
  assert.match(readSource('docs/fase2/PREREG.md'), /queda definido en la simulación tras ~1,6 h/);
  assert.match(help['study-vpin'].note, /el 66,4 % de la ventana \(vpin_frac_defined\)/);
  const real = built.blocks.xover.fidelity.vpinDefinedFraction.find((row) => row.market === 'real');
  assert.equal((100 * real.medianAcrossWindows).toFixed(1), '66.4');
});

test('the bands of the 21 criteria are not published: no text presents a band the model card does not state', () => {
  const es = load('results.es.json');
  const { cards, bandsPublished } = built.blocks.validation.criteria;
  assert.equal(bandsPublished, false);
  assert.match(es['validation.criteria.reading'], /La tabla de los 21 criterios con sus bandas no está publicada en el repositorio/);
  for (const card of cards) {
    const note = es[card.noteKey];
    if (card.bandPublished) continue;
    assert.doesNotMatch(note, /banda de|techo de|frente a una banda|frente a un techo/, card.id); // no band value in its note
    assert.deepEqual(numbersIn(note, 'es').filter((n) => !Number.isInteger(n) && n !== 26.5), [], `${card.id}: figures of a band or of a value against it`);
  }
  // The two published bands are the ones the model card gives.
  assert.match(es['validation.criteria.F0-1.note'], /frente a un techo de 5,146/);
  assert.match(es['validation.criteria.sign_acf_10_100.note'], /frente a una banda de 0,521–0,743/);
});

// --- panel help -----------------------------------------------------------------------------------------------------------

test('panel help: every panel of the plan, the three parts of the help and the same structure in both languages', () => {
  const es = load('panel-help.es.json');
  const en = load('panel-help.en.json');
  const glossary = new Set(load('glossary.es.json').terms.map((term) => term.id));
  const problems = [];
  for (const [lang, file] of [['es', es], ['en', en]]) {
    assert.deepEqual(Object.keys(file), ['schema', 'language', 'labels', 'panels'], lang);
    assert.equal(file.schema, 'marketlab-panel-help/1');
    assert.equal(file.language, lang);
    assert.deepEqual(Object.keys(file.labels), ['what', 'how', 'units', 'note'], lang);
    assert.deepEqual(Object.keys(file.panels), PANELS, lang);
    for (const [id, help] of Object.entries(file.panels)) {
      const fields = Object.keys(help).join();
      if (fields !== 'title,what,how,units,note,terms' && fields !== 'title,what,how,units,terms') problems.push(`${id}: fields in ${lang}`);
      for (const field of ['title', 'what', 'how', 'units', 'note']) {
        if (field === 'note' && !('note' in help)) continue;
        const text = help[field];
        if (typeof text !== 'string' || text.trim() === '' || text !== text.trim() || /\s{2,}/.test(text)) problems.push(`${id}: ${field} in ${lang}`);
        else for (const word of bannedWords(text)) problems.push(`${id}: ${field} in ${lang} names ${word}`);
      }
      if (!Array.isArray(help.terms) || help.terms.length === 0) problems.push(`${id}: terms in ${lang}`);
      else for (const term of help.terms) if (!glossary.has(term)) problems.push(`${id}: term "${term}" is not in the glossary (${lang})`);
    }
  }
  for (const id of PANELS) {
    const a = es.panels[id];
    const b = en.panels[id];
    if ('note' in a !== 'note' in b) problems.push(`${id}: the note exists in one language only`);
    if (a.terms.join() !== b.terms.join()) problems.push(`${id}: terms differ between languages`);
    for (const field of ['what', 'how', 'units', 'note']) {
      if (field in a && field in b && !sameSignificantFigures(a[field], b[field])) {
        problems.push(`${id}.${field}: figures differ: es [${numbersIn(a[field], 'es')}] en [${numbersIn(b[field], 'en')}]`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('panel help: the known limitations of the model are stated where they matter', () => {
  const es = load('panel-help.es.json').panels;
  assert.match(es.ladder.note, /5,4 frente a 3,1 BTC/); // queue at the best price too heavy
  assert.match(es['depth-curve'].note, /0,5–1 pb/); // book almost empty beyond the touch
  assert.match(es['perp-spot'].note, /0,44 frente a 0,76/); // slower pass-through
  assert.match(es['study-vpin'].note, /0,428/); // the published threshold is not reached in simulation
  assert.match(es.injections.note, /análisis de estrés, no realismo validado/);
  assert.match(es.sessions.note, /7 de noviembre de 2026/); // nothing after the sealing date
});

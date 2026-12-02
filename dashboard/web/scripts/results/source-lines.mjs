#!/usr/bin/env node
// Line numbers of the sources the result blocks and their texts cite, for the provenance the results screens show
// next to every figure («file:line»). The blocks locate their sources by heading and by the header row of a table,
// never by line number (see lib/markdown.mjs); this script only translates those references into the line where the
// heading or the header row sits today, so that a reader can open the file at the right place.
//
//   node web/scripts/results/source-lines.mjs           regenerate src/data/results/source-lines.json
//   node web/scripts/results/source-lines.mjs --check   fail if the file on disk is not up to date
//
// Keys: `file#heading#table` (empty strings for a missing heading or table), as `sourceLineKey` builds them.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_OUT, DEFAULT_REPO, DEFAULT_TEXT_REFS } from './extract.mjs';
import { citedPlaces } from './lib/content-check.mjs';
import { cleanCell, MarkdownDoc } from './lib/markdown.mjs';
import { isCitable } from './lib/sources.mjs';

export const LINES_FILE = 'source-lines.json';
const BLOCK_FILES = ['validation.json', 'xover.json', 'mlfilter.json'];

/** The key of a reference: the same function exists in the screens (`sourceLineKey`). */
export const sourceLineKey = (file, heading, table) => `${file}#${heading ?? ''}#${table ?? ''}`;

/** Every source reference of a block: the objects with a `file` and a `kind`. */
function collectRefs(node, out) {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out);
  } else if (node && typeof node === 'object') {
    if (typeof node.file === 'string' && typeof node.kind === 'string') out.push(node);
    else for (const value of Object.values(node)) collectRefs(value, out);
  }
  return out;
}

const splitHeader = (line) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map(cleanCell);

/** Line (1-based) of a reference in its file. */
function lineOf(text, ref) {
  const { file, heading, table, jsonPath } = ref;
  if (file.endsWith('.md')) {
    if (heading === null || heading === undefined) return 1;
    const doc = new MarkdownDoc(text, file);
    const section = doc.section(heading);
    if (table === null || table === undefined) return section.start; // the heading line, 1-based
    for (let i = section.start; i < section.end; i += 1) {
      const line = doc.lines[i];
      if (line.trim().startsWith('|') && splitHeader(line).join(' | ') === table) return i + 1;
    }
    throw new Error(`${file}: table [${table}] not found under heading "${heading}"`);
  }
  if (jsonPath) {
    // The line of the last key of the path (`$.a.b[2].c` → "c"), or of its first key when the last is an index.
    const keys = [...jsonPath.matchAll(/[.]([A-Za-z0-9_]+)/g)].map((m) => m[1]);
    const lines = text.split(/\r?\n/);
    for (const key of [...keys].reverse()) {
      const at = lines.findIndex((line) => line.includes(`"${key}"`));
      if (at >= 0) return at + 1;
    }
  }
  return 1; // a CSV: its header row
}

/** The table of lines for the blocks on disk and the text references. */
export function buildSourceLines({ repo = DEFAULT_REPO, out = DEFAULT_OUT, textRefs = DEFAULT_TEXT_REFS } = {}) {
  const refs = [];
  for (const name of BLOCK_FILES) collectRefs(JSON.parse(readFileSync(path.join(out, name), 'utf8')), refs);
  for (const ref of Object.values(JSON.parse(readFileSync(textRefs, 'utf8')))) {
    for (const place of citedPlaces(ref)) refs.push({ file: place.file, kind: 'markdown-text', heading: place.heading, table: null, jsonPath: null });
  }
  const texts = new Map();
  const lines = {};
  for (const ref of refs) {
    if (!isCitable(ref.file)) throw new Error(`source outside the published results: ${ref.file}`);
    const key = sourceLineKey(ref.file, ref.heading, ref.table);
    if (key in lines) continue;
    if (!texts.has(ref.file)) texts.set(ref.file, readFileSync(path.join(repo, ref.file), 'utf8'));
    lines[key] = lineOf(texts.get(ref.file), ref);
  }
  return Object.fromEntries(Object.entries(lines).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export const serialize = (lines) => `${JSON.stringify(lines, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = path.join(DEFAULT_OUT, LINES_FILE);
  const text = serialize(buildSourceLines());
  if (process.argv.includes('--check')) {
    let current = '';
    try {
      current = readFileSync(target, 'utf8');
    } catch {
      // Missing: not up to date.
    }
    if (current !== text) {
      console.error(`${LINES_FILE} is not up to date: run node web/scripts/results/source-lines.mjs`);
      process.exit(1);
    }
    console.log('Up to date.');
  } else {
    writeFileSync(target, text);
    console.log(`${LINES_FILE}: ${Object.keys(JSON.parse(text)).length} references`);
  }
}

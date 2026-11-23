// The line table of the sources: up to date with the blocks and the texts, and every line is where it says.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_OUT, DEFAULT_REPO } from './extract.mjs';
import { cleanCell } from './lib/markdown.mjs';
import { buildSourceLines, LINES_FILE, serialize } from './source-lines.mjs';

const built = buildSourceLines();

test('source-lines.json is up to date with the blocks and the text references', () => {
  assert.equal(readFileSync(path.join(DEFAULT_OUT, LINES_FILE), 'utf8'), serialize(built));
  assert.ok(Object.keys(built).length > 100);
});

test('every line points at the heading or the header row it names', () => {
  const problems = [];
  for (const [key, line] of Object.entries(built)) {
    const [file, heading, table] = key.split('#');
    const text = readFileSync(path.join(DEFAULT_REPO, file), 'utf8').split(/\r?\n/)[line - 1] ?? '';
    if (table) {
      if (!text.trim().startsWith('|') || !cleanCell(text).includes(cleanCell(table.split(' | ')[0]))) problems.push(`${key}: line ${line} is not the header row`);
    } else if (heading) {
      if (!/^#{1,6}\s/.test(text) || !cleanCell(text).includes(heading)) problems.push(`${key}: line ${line} is not the heading`);
    } else if (line !== 1 && !file.endsWith('.json')) problems.push(`${key}: a whole file starts at line 1, not ${line}`);
  }
  assert.deepEqual(problems, []);
});

test('the known places: the table of the model card §3.4 and the validation status note', () => {
  const at = (file, heading, table) => built[`${file}#${heading ?? ''}#${table ?? ''}`];
  const card = readFileSync(path.join(DEFAULT_REPO, 'docs/MODEL-CARD.md'), 'utf8').split(/\r?\n/);
  const heading = at('docs/MODEL-CARD.md', '3.4 Frequencies, costs and impact');
  assert.match(card[heading - 1], /^#+ 3\.4 Frequencies, costs and impact/);
  const table = at('docs/MODEL-CARD.md', '3.4 Frequencies, costs and impact', 'Measure | C99H1 | Real');
  assert.ok(table > heading);
  assert.match(card[table - 1], /^\|\s*Measure\s*\|/);
  assert.equal(at('scripts/figures/data/passthrough.csv'), 1);
});

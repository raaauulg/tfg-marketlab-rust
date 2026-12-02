// Tables are found by heading and by the signature of their header row, never by line number.

import assert from 'node:assert/strict';
import test from 'node:test';

import { capture, MarkdownDoc } from './lib/markdown.mjs';

const SAMPLE = `# Title

Intro with a table before any section.

| Tabla | Maker/maker |
|---|---|
| VIP9 | 2,2 bp |

## 1. First section (α = 0,05)

\`\`\`sh
# not a heading: a shell comment
\`\`\`

| Hipótesis | Punto | IC 95 % |
|---|---:|---|
| **H1** ρ(R2, R3) > 0,5 | 0,941 | [0,931; 0,963] |
| H2 | 0,103 | [0,078; 0,103] |

**10 BTC** (IS)

| Entrada | R1 | R2 |
|---|---|---|
| E1 | 3,19 | 6,31 |

**50 BTC** (IS)

| Entrada | R1 | R2 |
|---|---|---|
| E1 | 3,19 | 10,19 |

### 1.1 Subsection

| Segment | \\|mid − V\\| sim (bp) | ≤ 1.2 bp |
|---|---|---|
| OOS | 0.63 | **79/83** |

## 2. Lists

**Use it for** (caveats):

- **relative** comparison
  continued on a second line;
- the mechanics.

**Do not use it for**:

1. **absolute P&L**
   - nested one
   - nested two
2. stress.

After the list.
`;

const doc = new MarkdownDoc(SAMPLE, 'sample.md');

test('a table is located by its heading and its header row', () => {
  const table = doc.table({ heading: /^1\. First section/, header: ['Hipótesis', 'Punto', 'IC 95 %'] });
  assert.equal(table.heading, '1. First section (α = 0,05)');
  assert.deepEqual(table.cells, [
    ['H1 ρ(R2, R3) > 0,5', '0,941', '[0,931; 0,963]'],
    ['H2', '0,103', '[0,078; 0,103]'],
  ]);
  assert.equal(table.rows[0][0], '**H1** ρ(R2, R3) > 0,5'); // emphasis kept in the raw cells
});

test('inserting lines above a table does not move it', () => {
  const shifted = new MarkdownDoc(SAMPLE.replace('## 1. First section', 'A new paragraph.\n\nAnother one.\n\n## 1. First section'), 'sample.md');
  assert.deepEqual(
    shifted.table({ heading: /^1\. First section/, header: ['Hipótesis', 'Punto', 'IC 95 %'] }).cells,
    doc.table({ heading: /^1\. First section/, header: ['Hipótesis', 'Punto', 'IC 95 %'] }).cells,
  );
});

test('a section ends at the next heading of the same or a higher level, and code fences hide headings', () => {
  assert.throws(() => doc.table({ heading: /^1\.1 Subsection/, header: ['Hipótesis', 'Punto', 'IC 95 %'] }), /not found under heading "1\.1 Subsection"/);
  assert.equal(doc.headings.some((h) => /not a heading/.test(h.title)), false);
  const whole = doc.table({ heading: 'Title', header: ['Tabla', 'Maker/maker'] });
  assert.deepEqual(whole.cells, [['VIP9', '2,2 bp']]);
});

test('escaped pipes stay inside their cell', () => {
  const table = doc.table({ heading: '1.1 Subsection', header: ['Segment', '|mid − V| sim (bp)', '≤ 1.2 bp'] });
  assert.deepEqual(table.cells, [['OOS', '0.63', '79/83']]);
});

test('two tables with the same header need an anchor, and the anchor selects the table that follows it', () => {
  const header = ['Entrada', 'R1', 'R2'];
  assert.throws(() => doc.table({ heading: /^1\. First section/, header }), /2 tables with header \[Entrada \| R1 \| R2\].*add an anchor/);
  assert.equal(doc.table({ heading: /^1\. First section/, header, after: '**10 BTC**' }).cells[0][2], '6,31');
  assert.equal(doc.table({ heading: /^1\. First section/, header, after: '**50 BTC**' }).cells[0][2], '10,19');
  assert.throws(() => doc.table({ heading: /^1\. First section/, header, after: '**99 BTC**' }), /anchor \*\*99 BTC\*\* not found/);
});

test('a missing table and a table that changed shape are reported with what was found', () => {
  assert.throws(
    () => doc.table({ heading: /^1\. First section/, header: ['Hipótesis', 'Punto', 'IC 95 %', 'p'] }),
    /sample\.md: table with header \[Hipótesis \| Punto \| IC 95 % \| p\] not found under heading "1\. First section \(α = 0,05\)"; the table is missing or changed shape \(found: \[Hipótesis \| Punto \| IC 95 %\]/,
  );
  assert.throws(() => doc.table({ heading: /^2\. Lists/, header: ['A'] }), /found: no table at all/);
  assert.throws(() => doc.table({ heading: /^9\. Nowhere/, header: ['A'] }), /sample\.md: heading not found/);
  const ragged = new MarkdownDoc('# T\n\n| A | B |\n|---|---|\n| 1 |\n', 'ragged.md');
  assert.throws(() => ragged.table({ heading: 'T', header: ['A', 'B'] }), /ragged\.md:5: row with 1 cells in a table of 2 columns/);
});

test('an ambiguous heading is an error', () => {
  const twice = new MarkdownDoc('# T\n\n## Same\n\n## Same\n', 'twice.md');
  assert.throws(() => twice.section('Same'), /heading is ambiguous \(2 matches\)/);
});

test('lists: continuation lines, nested items and the anchor', () => {
  const use = doc.list(/^2\. Lists/, { after: /^\*\*Use it for\*\*/ });
  assert.deepEqual(use, [
    { text: '**relative** comparison continued on a second line;', children: [] },
    { text: 'the mechanics.', children: [] },
  ]);
  const not = doc.list(/^2\. Lists/, { after: /^\*\*Do not use it for\*\*/ });
  assert.deepEqual(not, [
    { text: '**absolute P&L**', children: ['nested one', 'nested two'] },
    { text: 'stress.', children: [] },
  ]);
});

test('prose of a section leaves tables and code out', () => {
  const text = doc.text(/^1\. First section/);
  assert.match(text, /\*\*10 BTC\*\* \(IS\)/);
  assert.doesNotMatch(text, /Hipótesis|not a heading/);
});

test('capture names the document and what was expected', () => {
  assert.equal(capture('18 of 21 criteria', /(\d+) of (\d+)/, 'x.md', 'the count')[2], '21');
  assert.throws(() => capture('eighteen', /(\d+) of (\d+)/, 'x.md', 'the count'), /x\.md: could not find the count/);
});

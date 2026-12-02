// Minimal CSV reader for the published tables: comma separated, optional double quotes, '#' comment lines.

import { parseMachineNumber } from './numbers.mjs';

function splitLine(line, file, lineNo) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') {
      cells.push(cell);
      cell = '';
    } else cell += ch;
  }
  if (quoted) throw new Error(`${file}:${lineNo}: unterminated quoted field`);
  cells.push(cell);
  return cells;
}

/**
 * Parses a CSV file whose header must be exactly `columns` (names and order).
 *
 * `columns` maps each column name to its kind: 'string', 'number' (required), 'number?' (empty cell is null)
 * or 'int'. A different header, a row of the wrong width or a cell of the wrong kind throws.
 *
 * @returns {{rows: Array<Record<string, string|number|null>>, comments: string[]}}
 */
export function parseCsv(text, file, columns) {
  const names = Object.keys(columns);
  const comments = [];
  const rows = [];
  let header = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (line.startsWith('#')) {
      comments.push(line.replace(/^#\s?/, ''));
      continue;
    }
    const cells = splitLine(line, file, i + 1);
    if (header === null) {
      header = cells;
      if (header.length !== names.length || header.some((name, k) => name !== names[k])) {
        throw new Error(`${file}: the table changed shape: expected columns [${names.join(', ')}] and found [${header.join(', ')}]`);
      }
      continue;
    }
    if (cells.length !== names.length) {
      throw new Error(`${file}:${i + 1}: row with ${cells.length} cells, expected ${names.length}`);
    }
    const row = {};
    names.forEach((name, k) => {
      const kind = columns[name];
      const raw = cells[k];
      try {
        if (kind === 'string') row[name] = raw;
        else if (kind === 'number?') row[name] = parseMachineNumber(raw);
        else {
          const value = parseMachineNumber(raw);
          if (value === null) throw new Error('empty cell');
          if (kind === 'int' && !Number.isInteger(value)) throw new Error(`not an integer: ${raw}`);
          row[name] = value;
        }
      } catch (err) {
        throw new Error(`${file}:${i + 1}: column '${name}': ${err.message}`);
      }
    });
    rows.push(row);
  }
  if (header === null) throw new Error(`${file}: no header row found`);
  return { rows, comments };
}

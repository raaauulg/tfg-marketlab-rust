// Locates tables, lists and prose in the published Markdown documents by heading and by the
// signature of the table header row, never by line number.

/** Cell text as written, without Markdown emphasis, code marks or escaped pipes. */
export function cleanCell(text) {
  return text.replace(/\\\|/g, '|').replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim();
}

function splitRow(line) {
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cell = '';
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '\\' && body[i + 1] === '|') {
      cell += '\\|';
      i += 1;
    } else if (body[i] === '|') {
      cells.push(cell);
      cell = '';
    } else cell += body[i];
  }
  cells.push(cell);
  return cells.map((c) => c.trim());
}

const isTableLine = (line) => line.trim().startsWith('|');
const isSeparator = (line) => /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line.trim());

function matches(matcher, text) {
  return typeof matcher === 'string' ? text === matcher : matcher.test(text);
}

export class MarkdownDoc {
  /**
   * @param {string} text  File contents.
   * @param {string} file  Path shown in error messages.
   */
  constructor(text, file) {
    this.file = file;
    this.lines = text.split(/\r?\n/);
    this.headings = [];
    let fenced = false;
    this.lines.forEach((line, index) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (fenced) return;
      const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (m) this.headings.push({ level: m[1].length, title: cleanCell(m[2]), index });
    });
  }

  /**
   * The section under the only heading that matches (exact title or regular expression): from the heading line to
   * the next heading of the same or a higher level.
   */
  section(heading) {
    const found = this.headings.filter((h) => matches(heading, h.title));
    if (found.length === 0) throw new Error(`${this.file}: heading not found: ${heading}`);
    if (found.length > 1) {
      throw new Error(`${this.file}: heading is ambiguous (${found.length} matches): ${heading}`);
    }
    const [h] = found;
    const next = this.headings.find((o) => o.index > h.index && o.level <= h.level);
    return { title: h.title, level: h.level, start: h.index + 1, end: next ? next.index : this.lines.length };
  }

  /** First line index in [start, end) that matches `after`, plus one; throws if the anchor is missing. */
  #anchor(section, after) {
    if (after === undefined) return section.start;
    for (let i = section.start; i < section.end; i += 1) {
      if (typeof after === 'string' ? this.lines[i].includes(after) : after.test(this.lines[i])) return i + 1;
    }
    throw new Error(`${this.file}: anchor ${after} not found under heading "${section.title}"`);
  }

  /** Every table in [from, to): header cells, body rows and the line of the header (for diagnostics only). */
  #tables(from, to) {
    const tables = [];
    let i = from;
    while (i < to) {
      if (isTableLine(this.lines[i]) && i + 1 < to && isSeparator(this.lines[i + 1])) {
        const header = splitRow(this.lines[i]).map(cleanCell);
        const rows = [];
        let j = i + 2;
        while (j < to && isTableLine(this.lines[j])) {
          rows.push(splitRow(this.lines[j]));
          j += 1;
        }
        tables.push({ header, rows, line: i + 1 });
        i = j;
      } else i += 1;
    }
    return tables;
  }

  /**
   * The table under `heading` whose header row is exactly `header` (cells compared after removing emphasis).
   * `after` (text or regular expression) restricts the search to the lines that follow the first matching line of
   * the section, for sections that hold several tables with the same header.
   *
   * @returns {{heading: string, header: string[], rows: string[][], cells: string[][]}}
   *          `rows` keeps the cells as written (escaped pipes resolved, emphasis kept); `cells` has them cleaned.
   */
  table({ heading, header, after }) {
    const section = this.section(heading);
    const from = this.#anchor(section, after);
    const tables = this.#tables(from, section.end);
    const same = (t) => t.header.length === header.length && t.header.every((c, k) => c === header[k]);
    const found = after === undefined ? tables.filter(same) : tables.slice(0, 1).filter(same);
    const where = `under heading "${section.title}"${after === undefined ? '' : ` after ${after}`}`;
    if (found.length === 0) {
      const seen = tables.map((t) => `[${t.header.join(' | ')}]`).join(', ') || 'no table at all';
      throw new Error(
        `${this.file}: table with header [${header.join(' | ')}] not found ${where}; the table is missing or changed shape (found: ${seen})`,
      );
    }
    if (found.length > 1) {
      throw new Error(`${this.file}: ${found.length} tables with header [${header.join(' | ')}] ${where}; add an anchor`);
    }
    const [table] = found;
    table.rows.forEach((row, k) => {
      if (row.length !== header.length) {
        throw new Error(
          `${this.file}:${table.line + 2 + k}: row with ${row.length} cells in a table of ${header.length} columns ${where}`,
        );
      }
    });
    return {
      heading: section.title,
      header: table.header,
      rows: table.rows.map((row) => row.map((c) => c.replace(/\\\|/g, '|'))),
      cells: table.rows.map((row) => row.map(cleanCell)),
    };
  }

  /** Prose of a section as one line of text (tables and code blocks left out, whitespace collapsed, emphasis kept). */
  text(heading, { after } = {}) {
    const section = this.section(heading);
    const from = this.#anchor(section, after);
    const out = [];
    let fenced = false;
    for (let i = from; i < section.end; i += 1) {
      const line = this.lines[i];
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        continue;
      }
      if (fenced || isTableLine(line)) continue;
      out.push(line.trim());
    }
    return out.join(' ').replace(/\\\|/g, '|').replace(/\s+/g, ' ').trim();
  }

  /** The leading block quote of the document (used for status notes), as one line of text. */
  leadingQuote() {
    const out = [];
    for (const line of this.lines) {
      if (line.startsWith('>')) out.push(line.replace(/^>\s?/, '').trim());
      else if (out.length > 0) break;
    }
    if (out.length === 0) throw new Error(`${this.file}: no leading block quote`);
    return out.join(' ').replace(/\\\|/g, '|').replace(/\s+/g, ' ').trim();
  }

  /**
   * The first list that follows `after` (or the heading) in a section. Each top-level item carries its own text
   * (continuation lines joined) and the texts of its nested items.
   *
   * @returns {Array<{text: string, children: string[]}>}
   */
  list(heading, { after } = {}) {
    const section = this.section(heading);
    const from = this.#anchor(section, after);
    const items = [];
    let started = false;
    let target = null; // where continuation lines are appended
    for (let i = from; i < section.end; i += 1) {
      const line = this.lines[i];
      const item = /^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
      if (item) {
        const indent = item[1].length;
        started = true;
        if (indent === 0) {
          items.push({ text: item[2].trim(), children: [] });
          target = { item: items[items.length - 1], child: -1 };
        } else if (items.length > 0) {
          const parent = items[items.length - 1];
          parent.children.push(item[2].trim());
          target = { item: parent, child: parent.children.length - 1 };
        }
        continue;
      }
      if (!started) continue;
      if (line.trim() === '') {
        // A blank line ends the list unless an indented line or another item follows.
        const next = this.lines.slice(i + 1, section.end).find((l) => l.trim() !== '');
        if (next === undefined || !/^(\s+\S|(?:[-*+]|\d+\.)\s)/.test(next)) break;
        continue;
      }
      if (/^\s+\S/.test(line) && target) {
        if (target.child < 0) target.item.text += ` ${line.trim()}`;
        else target.item.children[target.child] += ` ${line.trim()}`;
        continue;
      }
      break;
    }
    if (items.length === 0) {
      throw new Error(`${this.file}: no list found under heading "${section.title}"${after === undefined ? '' : ` after ${after}`}`);
    }
    const tidy = (s) => s.replace(/\\\|/g, '|').replace(/\s+/g, ' ').trim();
    return items.map((it) => ({ text: tidy(it.text), children: it.children.map(tidy) }));
  }
}

/**
 * Runs a regular expression on prose and returns its groups; a miss names the document and what was expected, so a
 * reworded sentence is reported instead of producing empty figures.
 */
export function capture(text, regex, file, what) {
  const m = regex.exec(text);
  if (!m) throw new Error(`${file}: could not find ${what} (pattern ${regex})`);
  return m;
}

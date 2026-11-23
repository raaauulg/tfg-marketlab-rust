// Deterministic JSON writer: objects and arrays that fit in one line stay in one line, so the row tables are
// compact and still produce readable diffs.

const LINE_WIDTH = 150;

function render(value, indent) {
  const flat = JSON.stringify(value);
  if (value === null || typeof value !== 'object' || flat.length + indent.length <= LINE_WIDTH) return flat;
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    return `[\n${value.map((v) => inner + render(v, inner)).join(',\n')}\n${indent}]`;
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${render(v, inner)}`).join(',\n')}\n${indent}}`;
}

/** JSON text with a trailing newline. */
export function stringify(value) {
  return `${render(value, '')}\n`;
}

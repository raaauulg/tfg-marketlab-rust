// A small type language with two outputs: TypeScript declarations (index.ts) and a strict runtime check of the
// generated JSON. Both come from the same definitions, so the published types cannot drift from the data.

export const t = {
  str: { k: 'str' },
  num: { k: 'num' },
  int: { k: 'int' },
  bool: { k: 'bool' },
  /** A string, a number or a boolean (free-form parameter values). */
  scalar: { k: 'scalar' },
  /** Key of a text in src/content/results.{es,en}.json. */
  key: { k: 'key' },
  nullable: (of) => ({ k: 'nullable', of }),
  arr: (of) => ({ k: 'arr', of }),
  tuple: (...items) => ({ k: 'tuple', items }),
  rec: (of) => ({ k: 'rec', of }),
  lit: (...values) => ({ k: 'lit', values }),
  obj: (fields) => ({ k: 'obj', fields }),
  ref: (name) => ({ k: 'ref', name }),
};

function tsOf(type, indent) {
  switch (type.k) {
    case 'str':
      return 'string';
    case 'num':
    case 'int':
      return 'number';
    case 'bool':
      return 'boolean';
    case 'key':
      return 'TextKey';
    case 'scalar':
      return 'string | number | boolean';
    case 'nullable':
      return `${tsOf(type.of, indent)} | null`;
    case 'arr': {
      const inner = tsOf(type.of, indent);
      return /[|&]/.test(inner) && !inner.startsWith('{') ? `Array<${inner}>` : `${inner}[]`;
    }
    case 'tuple':
      return `[${type.items.map((it) => tsOf(it, indent)).join(', ')}]`;
    case 'rec':
      return `Record<string, ${tsOf(type.of, indent)}>`;
    case 'lit':
      return type.values.map((v) => JSON.stringify(v)).join(' | ');
    case 'ref':
      return type.name;
    case 'obj': {
      const inner = `${indent}  `;
      const fields = Object.entries(type.fields).map(([name, field]) => {
        const safe = /^[A-Za-z_$][\w$]*$/.test(name) ? name : `'${name}'`;
        return `${inner}${safe}: ${tsOf(field, inner)};`;
      });
      return `{\n${fields.join('\n')}\n${indent}}`;
    }
    default:
      throw new Error(`unknown type kind: ${type.k}`);
  }
}

/**
 * TypeScript declarations for a set of named definitions.
 * @param {Record<string, {type: object, doc?: string}>} defs
 */
export function emitTypeScript(defs) {
  const out = [];
  for (const [name, { type, doc }] of Object.entries(defs)) {
    if (doc) out.push(`/** ${doc} */`);
    if (type.k === 'obj') out.push(`export interface ${name} ${tsOf(type, '')}`);
    else out.push(`export type ${name} = ${tsOf(type, '')};`);
    out.push('');
  }
  return out.join('\n');
}

/**
 * Checks a value against a type. Unknown and missing properties are errors.
 * @returns {{errors: string[], keys: Set<string>}} problems found and every text key met on the way.
 */
export function validate(value, type, defs, root = '$') {
  const errors = [];
  const keys = new Set();
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const walk = (v, ty, where) => {
    switch (ty.k) {
      case 'str':
        if (typeof v !== 'string') errors.push(`${where}: expected string`);
        break;
      case 'key':
        if (typeof v !== 'string' || v === '') errors.push(`${where}: expected text key`);
        else keys.add(v);
        break;
      case 'num':
        if (typeof v !== 'number' || !Number.isFinite(v)) errors.push(`${where}: expected finite number`);
        break;
      case 'int':
        if (typeof v !== 'number' || !Number.isInteger(v)) errors.push(`${where}: expected integer`);
        break;
      case 'bool':
        if (typeof v !== 'boolean') errors.push(`${where}: expected boolean`);
        break;
      case 'scalar':
        if (!['string', 'boolean'].includes(typeof v) && !(typeof v === 'number' && Number.isFinite(v))) errors.push(`${where}: expected scalar`);
        break;
      case 'nullable':
        if (v !== null) walk(v, ty.of, where);
        break;
      case 'arr':
        if (!Array.isArray(v)) errors.push(`${where}: expected array`);
        else v.forEach((item, i) => walk(item, ty.of, `${where}[${i}]`));
        break;
      case 'tuple':
        if (!Array.isArray(v) || v.length !== ty.items.length) errors.push(`${where}: expected tuple of ${ty.items.length}`);
        else ty.items.forEach((it, i) => walk(v[i], it, `${where}[${i}]`));
        break;
      case 'rec':
        if (!isObject(v)) errors.push(`${where}: expected object`);
        else for (const [k, item] of Object.entries(v)) walk(item, ty.of, `${where}.${k}`);
        break;
      case 'lit':
        if (!ty.values.includes(v)) errors.push(`${where}: expected one of ${ty.values.join(', ')}; got ${JSON.stringify(v)}`);
        break;
      case 'ref':
        if (!defs[ty.name]) errors.push(`${where}: unknown type ${ty.name}`);
        else walk(v, defs[ty.name].type, where);
        break;
      case 'obj':
        if (!isObject(v)) {
          errors.push(`${where}: expected object`);
          break;
        }
        for (const name of Object.keys(ty.fields)) {
          if (!(name in v)) errors.push(`${where}.${name}: missing`);
          else walk(v[name], ty.fields[name], `${where}.${name}`);
        }
        for (const name of Object.keys(v)) if (!(name in ty.fields)) errors.push(`${where}.${name}: not in the schema`);
        break;
      default:
        errors.push(`${where}: unknown type kind ${ty.k}`);
    }
  };
  walk(value, type, root);
  return { errors, keys };
}

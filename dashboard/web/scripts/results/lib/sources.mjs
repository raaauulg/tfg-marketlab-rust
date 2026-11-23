// Reads the published sources and remembers the sha256 of every file read, for SOURCES.lock.json.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parseCsv } from './csv.mjs';
import { MarkdownDoc } from './markdown.mjs';

/** Directories of the repository that hold published results; no figure of a block comes from anywhere else. */
const ALLOWED_PREFIXES = ['docs/', 'scripts/figures/data/'];

/**
 * Further files a glossary definition may cite for a parameter of the model: the configuration and the two source
 * files that define a figure no document states. They are read only to check and lock those citations.
 */
const REFERENCE_PREFIXES = [];
const REFERENCE_FILES = [
  'configs/c99h1/c99h1.yaml',
  'configs/c99h1/c99h1.yaml.ext.yaml',
  'configs/c99h1/inputs/intensity.json',
  'scripts/make_intensity.py',
  'crates/marketlab-c99h1/src/tape_follower.rs',
];

export const isPublishedResult = (relPath) => ALLOWED_PREFIXES.some((prefix) => relPath.startsWith(prefix)) && !relPath.includes('..');
export const isCitable = (relPath) =>
  isPublishedResult(relPath) || ((REFERENCE_PREFIXES.some((prefix) => relPath.startsWith(prefix)) || REFERENCE_FILES.includes(relPath)) && !relPath.includes('..'));

export class Sources {
  /** @param {string} repoRoot  Root of the repository working tree. */
  constructor(repoRoot) {
    this.repoRoot = repoRoot;
    this.hashes = new Map();
    this.cache = new Map();
  }

  /** Text of a file given by its path relative to the repository root (always with forward slashes). */
  read(relPath, { reference = false } = {}) {
    if (!(reference ? isCitable(relPath) : isPublishedResult(relPath))) {
      throw new Error(`source outside the published results: ${relPath}`);
    }
    if (!this.cache.has(relPath)) {
      let bytes;
      try {
        bytes = readFileSync(path.join(this.repoRoot, relPath));
      } catch (err) {
        throw new Error(`source file missing: ${relPath} (${err.code ?? err.message})`);
      }
      this.hashes.set(relPath, createHash('sha256').update(bytes).digest('hex'));
      this.cache.set(relPath, bytes.toString('utf8'));
    }
    return this.cache.get(relPath);
  }

  markdown(relPath) {
    return new MarkdownDoc(this.read(relPath), relPath);
  }

  csv(relPath, columns) {
    return parseCsv(this.read(relPath), relPath, columns);
  }

  json(relPath) {
    const text = this.read(relPath);
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`${relPath}: invalid JSON (${err.message})`);
    }
  }

  /** sha256 of every file read so far, sorted by path. */
  lock() {
    return Object.fromEntries([...this.hashes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
}

/** Reference to a CSV file. */
export const csvRef = (file, note) => ({ file, kind: 'csv', heading: null, table: null, jsonPath: null, note: note ?? null });

/** Reference to a key of a JSON file. */
export const jsonRef = (file, jsonPath, note) => ({ file, kind: 'json', heading: null, table: null, jsonPath, note: note ?? null });

/** Reference to a Markdown table: the heading that holds it and its header row. */
export const tableRef = (file, heading, header, note) => ({
  file,
  kind: 'markdown-table',
  heading,
  table: header.join(' | '),
  jsonPath: null,
  note: note ?? null,
});

/** Reference to the prose of a Markdown section. */
export const textRef = (file, heading, note) => ({ file, kind: 'markdown-text', heading, table: null, jsonPath: null, note: note ?? null });

/** Sha256 of a file on disk (used by the tests to compare with the lock). */
export function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

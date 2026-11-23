// Which tiles the strip shows, and with which preset; kept in local storage.

import { create } from "zustand";
import { STUDIES } from "../../studies/registry";

export interface StripTile {
  study: string;
  preset: string;
}

export const STRIP_STORAGE_KEY = "marketlab.studies.strip.v2";

/** The studies a first visit shows (those of the design), with their default preset, in the order of the registry. */
export const DEFAULT_STUDIES: readonly string[] = ["vpin", "book-imbalance", "resilience", "order-trade-ratio", "ti"];

export function defaultTiles(): StripTile[] {
  return [...STUDIES.values()]
    .filter((def) => DEFAULT_STUDIES.includes(def.id))
    .map((def) => ({ study: def.id, preset: def.presets[0]?.id ?? "default" }));
}

function valid(tiles: unknown): StripTile[] | null {
  if (!Array.isArray(tiles)) return null;
  const out: StripTile[] = [];
  for (const tile of tiles) {
    if (typeof tile !== "object" || tile === null) continue;
    const { study, preset } = tile as Record<string, unknown>;
    const def = typeof study === "string" ? STUDIES.get(study) : undefined;
    if (!def || out.some((other) => other.study === def.id)) continue;
    const known = def.presets.find((candidate) => candidate.id === preset);
    out.push({ study: def.id, preset: known?.id ?? def.presets[0]?.id ?? "default" });
  }
  return out;
}

function load(): StripTile[] {
  try {
    const text = typeof window === "undefined" ? null : window.localStorage.getItem(STRIP_STORAGE_KEY);
    return (text && valid(JSON.parse(text))) || defaultTiles();
  } catch {
    return defaultTiles();
  }
}

function save(tiles: readonly StripTile[]): void {
  try {
    window.localStorage.setItem(STRIP_STORAGE_KEY, JSON.stringify(tiles));
  } catch {
    // Without storage the choice lasts for the page only.
  }
}

interface StripState {
  tiles: readonly StripTile[];
  toggle(study: string): void;
  setPreset(study: string, preset: string): void;
}

export const useStrip = create<StripState>((set, get) => ({
  tiles: load(),
  toggle(study) {
    const tiles = get().tiles;
    let next: StripTile[];
    if (tiles.some((tile) => tile.study === study)) next = tiles.filter((tile) => tile.study !== study);
    else {
      // Insert in registry order.
      const order = [...STUDIES.keys()];
      const def = STUDIES.get(study);
      if (!def) return;
      next = [...tiles, { study, preset: def.presets[0]?.id ?? "default" }].sort((a, b) => order.indexOf(a.study) - order.indexOf(b.study));
    }
    save(next);
    set({ tiles: next });
  },
  setPreset(study, preset) {
    const next = get().tiles.map((tile) => (tile.study === study ? { ...tile, preset } : tile));
    save(next);
    set({ tiles: next });
  },
}));

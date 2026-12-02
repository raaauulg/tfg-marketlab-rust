// What the five agent panels share (flow, inventory and P&L, latency, perpetual vs spot, own desk): the
// family marks, signed and duration formats, and their style sheet.

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { FamilyId } from "../../core/agents";
import type { Formatters, MessageKey, Translate } from "../../i18n";
import "./agents.css";

/** The four families of the population, in their fixed order (the own desk comes apart). */
export const MARKET_FAMILIES: readonly FamilyId[] = ["background", "makers", "noise", "perp"];

/** What a row or a cell can belong to: a family, the initial liquidity of the exchange, or nobody known. */
export type OwnerKind = FamilyId | "seeded" | "other";

/** Dictionary key of the name of a family (or of the initial liquidity, or of "no owner"). */
export function ownerKey(owner: OwnerKind): MessageKey {
  return `family.${owner}` as MessageKey;
}

/**
 * The coloured mark that identifies a family next to its name: a stripe (rows of a table) or a square
 * (legends and matrix headers). The name itself stays in ink.
 */
export function FamilyMark({ owner, shape = "stripe", title }: { owner: OwnerKind; shape?: "stripe" | "square" | "dot"; title?: string }): ReactElement {
  return <span className={`ml-ag-mark ml-ag-mark--${shape} ml-ag-owner--${owner}`} title={title} aria-hidden={title === undefined ? true : undefined} />;
}

/** A number with an explicit sign: `+1,25`, `−0,30`, `0,00`. */
export function signed(fmt: Formatters, value: number, decimals: number): string {
  const text = fmt.fixed(value, decimals);
  return value > 0 && /[1-9]/.test(text) ? `+${text}` : text;
}

/** Splits a duration in ns into a value and its unit, with two or three significant digits. */
export function durationParts(ns: number): { value: number; decimals: number; unit: "ns" | "us" | "ms" | "s" } {
  const abs = Math.abs(ns);
  const pick = (value: number) => (value >= 10 ? 0 : value >= 1 ? 1 : 2);
  if (abs < 1e3) return { value: ns, decimals: 0, unit: "ns" };
  if (abs < 1e6) return { value: ns / 1e3, decimals: pick(abs / 1e3), unit: "us" };
  if (abs < 1e9) return { value: ns / 1e6, decimals: pick(abs / 1e6), unit: "ms" };
  return { value: ns / 1e9, decimals: pick(abs / 1e9), unit: "s" };
}

/** A duration in ns as text: `200 µs`, `2,0 ms`, `1,25 s`. */
export function formatDuration(ns: number, fmt: Formatters, t: Translate): string {
  if (!Number.isFinite(ns)) return "–";
  const { value, decimals, unit } = durationParts(ns);
  return t(`agents.unit.${unit}`, { v: fmt.fixed(value, decimals) });
}

/**
 * A value read a few times per second, like `usePolled`, but always with the latest `read` (which may close
 * over a renderer or a choice that changes after the first render).
 */
export function usePoll<T>(read: () => T, intervalMs: number): T {
  const latest = useRef(read);
  latest.current = read;
  const [value, setValue] = useState<T>(read);
  useEffect(() => {
    setValue(latest.current());
    const timer = setInterval(() => setValue(latest.current()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return value;
}

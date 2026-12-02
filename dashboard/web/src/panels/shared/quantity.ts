// How the panels write a quantity of the base asset (the tape, the ladder, the book in focus): three decimals, as
// the design; one under a thousandth takes the decimals of two significant figures, never more than the lot has
// («0,00012» rather than a «0,000» that reads as an empty level or trade). A positive quantity is never written as
// zero while the lot allows its digits.

import type { Formatters } from "../../i18n";

/** Decimals of the lot size (`1e-5` → 5), at most 8. */
export function lotDecimals(lot: number): number {
  return Math.min(8, Math.max(0, Math.round(-Math.log10(lot))));
}

/** A quantity in base units (lots × lot size) with the decimals above. */
export function quantityText(fmt: Formatters, value: number, decimals: number): string {
  if (value >= 0.001 || value <= 0 || decimals <= 3) return fmt.fixed(value, 3);
  return fmt.fixed(value, Math.min(decimals, 1 - Math.floor(Math.log10(value))));
}

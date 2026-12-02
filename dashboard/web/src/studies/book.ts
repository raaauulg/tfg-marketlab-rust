// Sums over the book that several studies share. Bids and asks are sorted by ascending price, so the best
// bid is the last level of its side and the best ask the first of its side.

import type { BookSideView, BookView } from "./types";

/** Quantity resting in the `n` occupied levels nearest the touch, in lots. */
export function topQuantity(side: BookSideView, isBid: boolean, n: number): number {
  const { length, qtys } = side;
  const count = Math.min(n, length);
  let sum = 0;
  if (isBid) for (let i = length - 1; i > length - 1 - count; i--) sum += qtys[i];
  else for (let i = 0; i < count; i++) sum += qtys[i];
  return sum;
}

/** Distance of a price from the mid, in basis points of the mid. `midAbs` is the mid in absolute ticks. */
export function distanceBp(mid: number, midAbs: number, price: number): number {
  return (Math.abs(mid - price) / midAbs) * 1e4;
}

/**
 * Notional within each of the `bands` (basis points from the mid, ascending) on one side, as price times
 * quantity in ticks × lots; multiply by `tickSize * lotSize` for quote units. A level belongs to a band when
 * its distance from the mid is at most the band, as in the depth moments of the validation.
 */
export function notionalWithin(
  side: BookSideView,
  isBid: boolean,
  mid: number,
  priceBase: number,
  bands: ArrayLike<number>,
  out: Float64Array,
  outOffset = 0,
): void {
  const { length, prices, qtys } = side;
  const midAbs = priceBase + mid;
  const widest = bands[bands.length - 1];
  for (let b = 0; b < bands.length; b++) out[outOffset + b] = 0;
  const step = isBid ? -1 : 1;
  for (let i = isBid ? length - 1 : 0; i >= 0 && i < length; i += step) {
    const price = prices[i];
    const distance = ((isBid ? mid - price : price - mid) / midAbs) * 1e4;
    if (distance > widest) break;
    const notional = (priceBase + price) * qtys[i];
    for (let b = bands.length - 1; b >= 0 && distance <= bands[b]; b--) out[outOffset + b] += notional;
  }
}

/** True when both sides of the touch exist. */
export function twoSided(bid: number, ask: number): boolean {
  return bid === bid && ask === ask;
}

/** Number of occupied levels on both sides. */
export function levelCount(book: BookView): number {
  return book.bids.length + book.asks.length;
}

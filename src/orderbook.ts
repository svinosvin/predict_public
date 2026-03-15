import { Orderbook, Market } from './types';
import { tickSize, roundPrice } from './markets';

export interface TargetResult {
  /** Target bid price, or null if orderbook is too thin / unsafe */
  price: number | null;
  /** Cumulative USD liquidity across all bid levels */
  totalBidUsd: number;
  /** Mid-price (average of best bid and best ask) */
  mid: number | null;
  /** Best ask price */
  bestAsk: number | null;
}

const SAFETY_TICKS = 2;

/**
 * Find the "anchor" price — the deepest bid level where cumulative USD
 * liquidity first reaches `minUsd`.
 *
 * The anchor must NOT be the lowest bid in the book — that level is
 * typically flooded with junk/floor orders (e.g. 0.1¢ with millions of
 * shares) and doesn't represent a real liquidity wall.
 *
 * Returns the bid price at that level, or null if no valid wall exists.
 */
function findAnchor(bids: [number, number][], minUsd: number): number | null {
  let cumulative = 0;
  for (let i = 0; i < bids.length; i++) {
    const [price, qty] = bids[i];
    cumulative += price * qty;
    if (cumulative >= minUsd) {
      // If this is the last (lowest) bid level, there's no real wall —
      // just floor orders. Skip this market.
      if (i === bids.length - 1) return null;
      return price;
    }
  }
  return null;  // orderbook too thin
}

/**
 * Calculate total bid-side USD liquidity.
 */
function totalLiquidity(bids: [number, number][]): number {
  let total = 0;
  for (const [price, qty] of bids) {
    total += price * qty;
  }
  return total;
}

/**
 * Calculate the target limit-order price for our BUY (bid) position.
 *
 * When minBestBidUsd > 0 (anchor mode):
 *   1. Walk down bids, find the price where cumulative USD >= minBestBidUsd
 *   2. target = anchor − (position − 1) × tick
 *   position=1 → at the anchor, position=2 → 1 tick below anchor
 *
 * When minBestBidUsd = 0 (simple mode):
 *   target = bestBid − (position − 1) × tick
 *   position=1 → at the best bid, position=2 → 1 tick below
 *
 * Safety: target is always at least SAFETY_TICKS below best ask.
 */
export function calcTargetBid(
  ob: Orderbook,
  position: number,
  market: Market,
  minBestBidUsd: number,
): TargetResult {
  const tick = tickSize(market);

  const bestBid = ob.bids[0]?.[0] ?? null;
  const bestAsk = ob.asks[0]?.[0] ?? null;

  const totalBidUsd = totalLiquidity(ob.bids);
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;

  if (bestBid === null) {
    return { price: null, totalBidUsd: 0, mid, bestAsk };
  }

  let target: number;

  if (minBestBidUsd > 0) {
    // Anchor mode: place behind liquidity wall
    const anchor = findAnchor(ob.bids, minBestBidUsd);
    if (anchor === null) {
      // Not enough liquidity — skip (no wall to protect the order)
      return { price: null, totalBidUsd, mid, bestAsk };
    }
    target = anchor - (position - 1) * tick;
  } else {
    // Simple mode: position relative to best bid
    target = bestBid - (position - 1) * tick;
  }

  // Safety: must be at least SAFETY_TICKS below best ask
  if (bestAsk !== null) {
    const ceiling = bestAsk - SAFETY_TICKS * tick;
    if (target >= ceiling) target = ceiling;
  }

  // Clamp upper bound only; if target falls below minimum tick, skip
  target = Math.min(1 - tick, target);
  target = roundPrice(target, market);

  if (target < tick) return { price: null, totalBidUsd, mid, bestAsk };
  return { price: target, totalBidUsd, mid, bestAsk };
}

/**
 * Calculate the target NO-side BUY price from the YES-side orderbook.
 *
 * Derives the virtual NO-side book by inverting YES bids/asks:
 *   NO bids come from YES asks: NO bid price = 1 − YES ask price
 *   NO best ask = 1 − YES best bid
 */
export function calcNoTargetBid(
  ob: Orderbook,
  position: number,
  market: Market,
  minBestBidUsd: number,
): TargetResult {
  const tick = tickSize(market);

  const yesBestBid = ob.bids[0]?.[0] ?? null;
  const yesBestAsk = ob.asks[0]?.[0] ?? null;

  const noBestBid = yesBestAsk !== null ? roundPrice(1 - yesBestAsk, market) : null;
  const noBestAsk = yesBestBid !== null ? roundPrice(1 - yesBestBid, market) : null;

  // Build virtual NO-side bids from YES asks (inverted)
  const noBids: [number, number][] = ob.asks.map(([yesAskPrice, yesAskQty]) => [
    roundPrice(1 - yesAskPrice, market),
    yesAskQty,
  ]);

  const totalBidUsd = totalLiquidity(noBids);
  const mid = noBestBid !== null && noBestAsk !== null ? (noBestBid + noBestAsk) / 2 : null;

  if (noBestBid === null) {
    return { price: null, totalBidUsd: 0, mid, bestAsk: noBestAsk };
  }

  let target: number;

  if (minBestBidUsd > 0) {
    const anchor = findAnchor(noBids, minBestBidUsd);
    if (anchor === null) {
      return { price: null, totalBidUsd, mid, bestAsk: noBestAsk };
    }
    target = anchor - (position - 1) * tick;
  } else {
    target = noBestBid - (position - 1) * tick;
  }

  if (noBestAsk !== null) {
    const ceiling = noBestAsk - SAFETY_TICKS * tick;
    if (target >= ceiling) target = ceiling;
  }

  target = Math.min(1 - tick, target);
  target = roundPrice(target, market);

  if (target < tick) return { price: null, totalBidUsd, mid, bestAsk: noBestAsk };
  return { price: target, totalBidUsd, mid, bestAsk: noBestAsk };
}

/**
 * Return true if the given YES mid price means the market is heavily
 * one-sided (> 90 % or < 10 %).
 */
export function isExtreme(mid: number): boolean {
  return mid > 0.9 || mid < 0.1;
}

import { Market, MarketStats, BotConfig } from './types';
import { PredictApi } from './api';
import { logger } from './logger';
import { expandCategories, marketMatchesCategory, printAvailableCategories } from './categories';

export interface FilteredMarket extends Market {
  stats: MarketStats;
  hasPoints: boolean;
  daysToExpiration: number | null;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const MONTH_MAP: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
  jan: 0, feb: 1, mar: 2, apr: 3, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Extract expiration date from market fields.
 * Priority: boostEndsAt → parsed from question → title → description → null (unknown).
 */
function getDaysToExpiration(market: Market): number | null {
  // 1. boostEndsAt (short-term markets like crypto up/down)
  if (market.boostEndsAt) {
    try {
      const ms = new Date(market.boostEndsAt).getTime() - Date.now();
      return ms / (1000 * 60 * 60 * 24);
    } catch { /* fall through */ }
  }

  // 2. Parse from question, title, and description text
  for (const text of [market.question ?? '', market.title ?? '', market.description ?? '']) {
    const date = parseDateFromText(text);
    if (date) {
      const ms = date.getTime() - Date.now();
      return ms / (1000 * 60 * 60 * 24);
    }
  }

  return null;
}

/**
 * Try to extract a deadline date from text like:
 *   "before March 2026"       → Feb 28, 2026
 *   "by June 30, 2026"        → Jun 30, 2026
 *   "by March 31st, 2026"     → Mar 31, 2026
 *   "on March 1st, 2026"      → Mar 1, 2026
 *   "February 26, 3:00PM"     → Feb 26, current/next year
 */
function parseDateFromText(text: string): Date | null {
  // Pattern: "before YYYY" (no month) → Dec 31 of previous year
  const beforeYearOnly = text.match(/before\s+(20\d{2})(?!\d)/i);
  if (beforeYearOnly && !text.match(/before\s+\w+\s+20\d{2}/i)) {
    const year = parseInt(beforeYearOnly[1]);
    return new Date(year - 1, 11, 31, 23, 59, 59);
  }

  // Pattern: "before Month YYYY" → last day of previous month
  const beforeMatch = text.match(/before\s+(\w+)\s+(20\d{2})/i);
  if (beforeMatch) {
    const monthIdx = MONTH_MAP[beforeMatch[1].toLowerCase()];
    const year = parseInt(beforeMatch[2]);
    if (monthIdx !== undefined) {
      // "before March 2026" → Feb 28, 2026 (day 0 of March = last day of Feb)
      return new Date(year, monthIdx, 0, 23, 59, 59);
    }
  }

  // Pattern: "by/on Month DD(st/nd/rd/th)?, YYYY"
  const byMatch = text.match(/(?:by|on)\s+(\w+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})/i);
  if (byMatch) {
    const monthIdx = MONTH_MAP[byMatch[1].toLowerCase()];
    const day = parseInt(byMatch[2]);
    const year = parseInt(byMatch[3]);
    if (monthIdx !== undefined) {
      return new Date(year, monthIdx, day, 23, 59, 59);
    }
  }

  // Pattern: "Month DD(st/nd/rd/th)?, YYYY" (standalone date)
  const dateMatch = text.match(/(\w+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})/i);
  if (dateMatch) {
    const monthIdx = MONTH_MAP[dateMatch[1].toLowerCase()];
    const day = parseInt(dateMatch[2]);
    const year = parseInt(dateMatch[3]);
    if (monthIdx !== undefined) {
      return new Date(year, monthIdx, day, 23, 59, 59);
    }
  }

  // Pattern: "after the Month YYYY meeting" → first of that month
  const meetingMatch = text.match(/(?:after the)\s+(\w+)\s+(20\d{2})\s+meeting/i);
  if (meetingMatch) {
    const monthIdx = MONTH_MAP[meetingMatch[1].toLowerCase()];
    const year = parseInt(meetingMatch[2]);
    if (monthIdx !== undefined) {
      return new Date(year, monthIdx + 1, 0, 23, 59, 59); // end of that month
    }
  }

  // Pattern: "Starts Mar 8 @ 4:00AM" or "Mar 8 @ 4:00AM" (sports events, no year)
  const startsMatch = text.match(/(?:starts?\s+)?(\w+)\s+(\d{1,2})(?:st|nd|rd|th)?\s*[@at]+\s*\d{1,2}:\d{2}\s*(?:AM|PM)/i);
  if (startsMatch) {
    const monthIdx = MONTH_MAP[startsMatch[1].toLowerCase()];
    const day = parseInt(startsMatch[2]);
    if (monthIdx !== undefined) {
      const now = new Date();
      let year = now.getFullYear();
      const candidate = new Date(year, monthIdx, day, 23, 59, 59);
      // If date is more than 30 days in the past, assume next year
      if (candidate.getTime() < now.getTime() - 30 * 24 * 60 * 60 * 1000) year++;
      return new Date(year, monthIdx, day, 23, 59, 59);
    }
  }

  // Pattern: "Month DD" without year (e.g. "Mar 8", "March 15") — assume current/next year
  const shortDateMatch = text.match(/(\w+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s|,|$)/i);
  if (shortDateMatch) {
    const monthIdx = MONTH_MAP[shortDateMatch[1].toLowerCase()];
    const day = parseInt(shortDateMatch[2]);
    if (monthIdx !== undefined) {
      const now = new Date();
      let year = now.getFullYear();
      const candidate = new Date(year, monthIdx, day, 23, 59, 59);
      if (candidate.getTime() < now.getTime() - 30 * 24 * 60 * 60 * 1000) year++;
      return new Date(year, monthIdx, day, 23, 59, 59);
    }
  }

  return null;
}

function marketHasPoints(market: Market): boolean {
  const st = market.spreadThreshold;
  return st !== null && st !== '' && st !== '0';
}

// ── Stats cache ───────────────────────────────────────────────────────────────
// Volume stats change slowly — cache them to avoid hundreds of API calls on
// every market refresh (≈150ms each due to rate limiting).

const STATS_CACHE_TTL_MS = 30 * 60 * 1000; // 30 min
const statsCache = new Map<string, { stats: MarketStats; fetchedAt: number }>();

function getCachedStats(marketId: string): MarketStats | null {
  const entry = statsCache.get(marketId);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt > STATS_CACHE_TTL_MS) {
    statsCache.delete(marketId);
    return null;
  }
  return entry.stats;
}

function setCachedStats(marketId: string, stats: MarketStats): void {
  statsCache.set(marketId, { stats, fetchedAt: Date.now() });
}

/** Invalidate stats cache for specific markets (e.g. before re-verifying orders) */
export function invalidateStatsCache(marketIds: string[]): void {
  for (const id of marketIds) statsCache.delete(id);
}

// ── Main export ───────────────────────────────────────────────────────────────

export async function fetchAndFilterMarkets(
  api: PredictApi,
  config: BotConfig,
): Promise<FilteredMarket[]> {
  logger.info('Fetching markets…');
  const all = await api.getAllMarkets();
  logger.info(`Total markets from API: ${all.length}`);

  // API already filters to tradingStatus=OPEN, but guard just in case
  const active = all.filter(m => {
    const ts = (m.tradingStatus ?? '').toUpperCase();
    const s  = (m.status ?? '').toUpperCase();
    return ts === 'OPEN' || s === 'ACTIVE' || s === 'OPEN';
  });

  // ── Category filter ────────────────────────────────────────────────────────
  const categoryKeywords = expandCategories(config.categories ?? []);

  if (categoryKeywords) {
    logger.info(`Category filter: [${config.categories.join(', ')}] → ${categoryKeywords.length} keywords`);
  } else {
    logger.info('Category filter: ALL (no restriction)');
  }

  // Print available slugs so user can fine-tune
  printAvailableCategories(active);

  // ── Pre-filter without network calls ────────────────────────────────────────
  interface Candidate { market: Market; hasPoints: boolean; days: number | null }
  const candidates: Candidate[] = [];

  for (const market of active) {
    if (categoryKeywords && !marketMatchesCategory(market, categoryKeywords)) continue;
    const override = config.markets[market.id];
    if (override?.enabled === false) continue;
    const days = getDaysToExpiration(market);
    if (days !== null && days < config.minDaysToExpiration) {
      logger.debug(`Skip ${market.id}: expires in ${days.toFixed(1)}d`);
      continue;
    }
    const hasPoints = marketHasPoints(market);
    if (config.onlyPointsMarkets && !hasPoints) continue;
    candidates.push({ market, hasPoints, days });
  }

  const needStats = config.minVolumeAllTime > 0 || config.minVolume24h > 0;

  let statsResults: MarketStats[];
  if (needStats) {
    // Split into cached hits and cache misses
    const toFetch: number[] = [];
    statsResults = new Array(candidates.length);

    for (let i = 0; i < candidates.length; i++) {
      const cached = getCachedStats(candidates[i].market.id);
      if (cached) {
        statsResults[i] = cached;
      } else {
        toFetch.push(i);
      }
    }

    if (toFetch.length > 0) {
      logger.info(
        `Fetching stats for ${toFetch.length} markets (${candidates.length - toFetch.length} cached)…`,
      );
      // Fetch in batches to avoid overwhelming the API with parallel requests
      const BATCH_SIZE = 10;
      const fetched: MarketStats[] = new Array(toFetch.length);
      for (let b = 0; b < toFetch.length; b += BATCH_SIZE) {
        const batch = toFetch.slice(b, b + BATCH_SIZE);
        const batchResults = await Promise.all(
          batch.map(i =>
            api.getMarketStats(candidates[i].market.id).catch((e: unknown) => {
              logger.debug(`Stats unavailable for ${candidates[i].market.id}: ${(e as Error).message}`);
              return { totalLiquidityUsd: 0, volumeTotalUsd: 0, volume24hUsd: 0 } as MarketStats;
            }),
          ),
        );
        for (let j = 0; j < batchResults.length; j++) {
          fetched[b + j] = batchResults[j];
        }
      }
      for (let j = 0; j < toFetch.length; j++) {
        const idx = toFetch[j];
        statsResults[idx] = fetched[j];
        setCachedStats(candidates[idx].market.id, fetched[j]);
      }
    } else {
      logger.info(`All ${candidates.length} market stats served from cache`);
    }
  } else {
    logger.info(`Volume filters disabled — skipping stats fetch for ${candidates.length} markets`);
    statsResults = candidates.map(() => ({ totalLiquidityUsd: 0, volumeTotalUsd: 0, volume24hUsd: 0 }));
  }

  // ── Apply volume filters ──────────────────────────────────────────────────────
  const results: FilteredMarket[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const { market, hasPoints, days } = candidates[i];
    const stats = statsResults[i];
    if (needStats && stats.volumeTotalUsd < config.minVolumeAllTime) continue;
    if (needStats && stats.volume24hUsd < config.minVolume24h) continue;
    results.push({ ...market, stats, hasPoints, daysToExpiration: days });
  }

  const pts = results.filter(m => m.hasPoints).length;
  logger.success(`Eligible markets: ${results.length}  (${pts} with points)`);
  return results;
}

/** Returns the label of an outcome (handles both `name` and `title` fields) */
function outcomeLabel(o: Market['outcomes'][0]): string {
  return (o.name ?? o.title ?? '').toLowerCase();
}

export function getYesTokenId(market: Market): string | null {
  if (!market.outcomes?.length) return null;
  // Only return tokenId for standard yes/up outcomes — never fall back to
  // arbitrary outcomes like team names (CLIPPERS, GRIZZLIES etc.)
  const yes = market.outcomes.find(o => {
    const lbl = outcomeLabel(o);
    return lbl === 'yes' || lbl === 'up';
  });
  return yes?.onChainId ?? null;
}

export function getNoTokenId(market: Market): string | null {
  if (!market.outcomes || market.outcomes.length < 2) return null;
  const no = market.outcomes.find(o => {
    const lbl = outcomeLabel(o);
    return lbl === 'no' || lbl === 'down';
  });
  return no?.onChainId ?? null;
}

/** Get market's price precision tick size (e.g. decimalPrecision=2 → 0.01) */
export function tickSize(market: Market): number {
  return 1 / Math.pow(10, market.decimalPrecision ?? 2);
}

/** Round price to market's decimal precision */
export function roundPrice(price: number, market: Market): number {
  const factor = Math.pow(10, market.decimalPrecision ?? 2);
  return Math.round(price * factor) / factor;
}

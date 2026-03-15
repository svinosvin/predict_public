import { Market } from './types';

// ── Built-in group aliases ────────────────────────────────────────────────────
// Each alias expands to a list of keyword patterns matched against categorySlug / title.

export const CATEGORY_GROUPS: Record<string, string[]> = {
  all:       [],   // special: disables filter
  cs2:       ['cs2', 'counter-strike'],
  cricket:   ['cricket', 'ipl', 't20i', 'odi', 'test-match'],
  dota2:     ['dota2', 'dota-2', 'dota 2'],
  esports:   ['cs2', 'counter-strike', 'dota', 'valorant', 'lol', 'overwatch', 'esport', 'gaming'],
  sports:    ['nba', 'nfl', 'mlb', 'nhl', 'soccer', 'football', 'basketball',
              'tennis', 'golf', 'ufc', 'mma', 'formula', ' f1 ', 'cricket',
              'rugby', 'hockey', 'baseball'],
  politics:  ['election', 'president', 'senate', 'congress', 'vote', 'democrat',
              'republican', 'parliament', 'minister', 'trump', 'biden', 'harris'],
  economy:   ['gdp', 'inflation', 'fed ', 'interest-rate', 'interest rate',
              'recession', 'unemployment', 'cpi', 'pce'],
  crypto:    ['btc', 'bnb', 'eth', 'sol', 'xrp', 'crypto', 'bitcoin', 'ethereum',
              'usd-up-down', 'usd up or down'],
};

/**
 * Expand a user-supplied categories list into a flat list of keyword strings.
 * Group aliases are expanded; raw keywords are kept as-is.
 * Returns null if filter should be disabled ("all" or empty).
 */
export function expandCategories(categories: string[]): string[] | null {
  if (!categories.length) return null;

  const keywords: string[] = [];
  for (const entry of categories) {
    const key = entry.toLowerCase().trim();
    if (key === 'all') return null;           // "all" anywhere → no filter
    const group = CATEGORY_GROUPS[key];
    if (group) {
      if (group.length === 0) return null;   // group with no keywords = "all"
      keywords.push(...group);
    } else {
      keywords.push(key);                    // raw keyword
    }
  }
  return keywords.length ? [...new Set(keywords)] : null;
}

/**
 * Return true if the market matches at least one keyword.
 * Matching is case-insensitive substring search on:
 *   1. market.categorySlug
 *   2. market.title
 */
export function marketMatchesCategory(market: Market, keywords: string[]): boolean {
  const slug  = (market.categorySlug ?? '').toLowerCase();
  const title = (market.title ?? '').toLowerCase();
  return keywords.some(kw => slug.includes(kw) || title.includes(kw));
}

/**
 * Print a summary of available category slugs found in the market list,
 * grouped by their first slug segment (the "sport/type" prefix).
 */
export function printAvailableCategories(markets: Market[]): void {
  const prefixMap = new Map<string, number>();
  for (const m of markets) {
    const slug = m.categorySlug ?? '';
    if (!slug) continue;
    const prefix = slug.split('-')[0] ?? slug;
    prefixMap.set(prefix, (prefixMap.get(prefix) ?? 0) + 1);
  }
  const sorted = [...prefixMap.entries()].sort((a, b) => b[1] - a[1]);
  const lines = sorted.map(([p, n]) => `${p}(${n})`).join('  ');
  console.log(`\x1b[90m  Available category prefixes → \x1b[0m${lines}`);
}

export interface MarketOutcome {
  onChainId: string;
  /** API returns "name" field (e.g. "Yes", "No", "Up", "Down") */
  name: string;
  /** Some API responses may use "title" instead */
  title?: string;
  indexSet?: number;
  status?: string;
}

export interface MarketResolution {
  name: string;
  status: string;
  indexSet?: number;
  onChainId?: string;
}

export interface Market {
  id: string;
  title: string;
  question: string;
  /** e.g. "REGISTERED", "RESOLVED" */
  status: string;
  /** e.g. "OPEN", "CLOSED" — the real trading state */
  tradingStatus: string;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  feeRateBps: number;
  outcomes: MarketOutcome[];
  conditionId: string;
  /** Non-null when market has active point rewards */
  spreadThreshold: string | null;
  shareThreshold: string | null;
  categorySlug: string;
  createdAt: string;
  /** Boost end date — used for short-term markets (crypto up/down) */
  boostEndsAt?: string | null;
  /** Market description — may contain resolution date details */
  description?: string;
  /** Price decimal precision, e.g. 2 means 0.55 */
  decimalPrecision: number;
  resolution?: MarketResolution;
}

export interface MarketStats {
  totalLiquidityUsd: number;
  volumeTotalUsd: number;
  volume24hUsd: number;
}

export interface Orderbook {
  marketId: string;
  updateTimestampMs?: number;
  /** [price, quantity] sorted highest-price first (best bid first) */
  bids: [number, number][];
  /** [price, quantity] sorted lowest-price first (best ask first) */
  asks: [number, number][];
}

export interface OpenOrderRaw {
  hash: string;
  salt: string;
  maker: string;
  signer: string;
  taker: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  expiration: string;
  nonce: string;
  feeRateBps: string;
  side: number;
  signatureType: number;
  signature: string;
}

export interface OpenOrder {
  id: string;
  order: OpenOrderRaw;
  marketId: string;
  currency: string;
  amount: string;
  amountFilled: string;
  isNegRisk: boolean;
  strategy: string;
  status: string;
  /** > "0" if this order is currently earning points */
  rewardEarningRate: string;
  pricePerShare?: string;
}

export interface BotConfig {
  /** Position in order book 1–5 (1 = best bid, highest points) */
  orderBookPosition: number;
  /** Liquidity anchor: cumulative bid USD threshold. Place order behind this wall. 0 = use best bid. */
  minBestBidUsd: number;
  /** Skip markets expiring in fewer than this many days */
  minDaysToExpiration: number;
  /** Skip markets with all-time volume below this (USD) */
  minVolumeAllTime: number;
  /** Skip markets with 24h volume below this (USD) */
  minVolume24h: number;
  /** Only trade on markets with active point rewards */
  onlyPointsMarkets: boolean;
  /** Also place orders on NO side for extreme markets (>90% / <10%) */
  tradeBothSides: boolean;
  /**
   * Degen mode — when OFF (default): buy the DOMINANT outcome (YES if mid >= 50%).
   * When ON: buy the MINORITY outcome (NO if YES mid >= 50%, YES if NO mid >= 50%).
   * Bot automatically switches sides if the odds flip.
   */
  degenMode: boolean;
  /**
   * Minimum best-bid price of the traded outcome in cents (0–100).
   * 0 = no filter (all prices accepted).
   * Example: 5 means skip markets where the best bid of our side < 5¢.
   */
  minBidPriceCents: number;
  /**
   * Maximum best-bid price of the traded outcome in cents (0–100).
   * 100 = no filter.
   * Example: 95 means skip markets where the best bid of our side > 95¢.
   */
  maxBidPriceCents: number;
  /** Dollar amount per limit order */
  orderAmountUsd: number;
  /** Polling interval in milliseconds */
  pollIntervalMs: number;
  /**
   * Category keyword filter.
   * Each entry is matched case-insensitively against the market's categorySlug AND title.
   * A market passes if its slug/title contains ANY of the keywords.
   * Empty array or ["all"] = no category filter (trade all markets).
   *
   * Built-in group aliases expand to multiple keywords automatically:
   *   "cs2"      → ["cs2", "counter-strike"]
   *   "cricket"  → ["cricket", "ipl", "t20", "odi", "test-match"]
   *   "sports"   → ["nba", "nfl", "mlb", "nhl", "soccer", "football", "basketball",
   *                  "tennis", "golf", "ufc", "mma", "formula", "f1"]
   *   "politics" → ["election", "president", "senate", "congress", "vote", "democrat",
   *                  "republican", "parliament", "minister"]
   *   "economy"  → ["gdp", "inflation", "fed", "interest-rate", "recession", "unemployment"]
   *   "crypto"   → ["btc", "bnb", "eth", "sol", "xrp", "crypto", "bitcoin", "usd"]
   *   "esports"  → ["cs2", "dota", "lol", "valorant", "overwatch", "esport", "gaming"]
   *   "dota2"    → ["dota2", "dota-2"]
   */
  categories: string[];
  /** Per-market overrides: { [marketId]: { enabled: boolean } } */
  markets: Record<string, { enabled: boolean }>;
  /** Blacklisted outcome keys ("marketId:tokenId") — bot won't place orders on these */
  blacklist: string[];
}

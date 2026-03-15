import { Side } from '@predictdotfun/sdk';
import { PredictApi } from './api';
import { AuthManager } from './auth';
import { BotConfig, OpenOrder, Market } from './types';
import {
  FilteredMarket,
  fetchAndFilterMarkets,
  getYesTokenId,
  getNoTokenId,
  tickSize,
  roundPrice,
  invalidateStatsCache,
} from './markets';
import { calcTargetBid, calcNoTargetBid, isExtreme } from './orderbook';
import { placeOrder, cancelOrders, derivePrice, PlaceIntent } from './orders';
import { logger } from './logger';
import { getConfig, updateConfig } from './config';
import { loadStats, recordSessionStart, recordSessionStop, recordBalance } from './stats';

// ── Types ─────────────────────────────────────────────────────────────────────

interface TrackedOrder {
  orderId: string;
  pricePerShare: number;
  /** true = order was placed by the bot in this session; false = adopted from existing open orders */
  ownedByBot: boolean;
  /** Last-seen amountFilled from API snapshot — used to distinguish fills from cancels */
  lastAmountFilled: string;
}

// ── Bot ───────────────────────────────────────────────────────────────────────

export class Bot {
  private running = false;
  private activeMarkets: FilteredMarket[] = [];
  /** key = marketId:tokenId */
  private tracked = new Map<string, TrackedOrder>();
  private lastMarketFetch = 0;
  private readonly MARKET_CACHE_MS = 5 * 60 * 1000;
  /** Round-robin index for discovering new markets */
  private discoverIndex = 0;
  /** Max new markets to scan per tick (rest of bandwidth goes to monitoring) */
  private readonly DISCOVER_BATCH_SIZE = 10;
  /** Max concurrent processMarket calls (rate limiter staggers the actual API calls) */
  private readonly CONCURRENCY = 5;
  /** Timestamp when the bot was last started/resumed */
  private startedAt = 0;
  /** Markets that were warned as stale (not in activeMarkets) — cancel only on 2nd consecutive refresh */
  private staleWarned = new Set<string>();
  /** Order IDs that the bot itself cancelled (to distinguish from external cancels) */
  private selfCancelledIds = new Set<string>();
  /** After cancelAllOrders, skip ticks until this timestamp to prevent immediate re-placement */
  private cancelCooldownUntil = 0;
  /** Last time we checked the wallet balance */
  private lastBalanceCheck = 0;
  private readonly BALANCE_CHECK_MS = 2 * 60 * 1000; // every 2 minutes

  constructor(
    private readonly api: PredictApi,
    private readonly auth: AuthManager,
  ) {}

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.running = true;
    this.startedAt = Date.now();
    loadStats();
    recordSessionStart();
    logger.separator();
    logger.info('Predict.fun Market-Maker Bot starting…');

    await this.auth.init();
    await this.auth.ensureAuthenticated();

    // Startup diagnostics: wallet balance + existing state
    await this.printStartupStatus();

    await this.refreshMarkets();

    logger.success(`Bot ready. Active markets: ${this.activeMarkets.length}`);
    logger.separator();

    await this.loop();
  }

  stop(): void {
    this.running = false;
    recordSessionStop();
    logger.info('Bot stopping…');
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Resume the tick loop without repeating startup diagnostics. */
  async resume(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.startedAt = Date.now();
    recordSessionStart();
    await this.auth.ensureAuthenticated();
    await this.refreshMarkets();
    logger.success(`Bot resumed. Active markets: ${this.activeMarkets.length}`);
    this.loop();          // fire-and-forget — same as start()
  }

  /** Stop the loop and cancel every open order. */
  async stopAndCancelAll(): Promise<number> {
    this.stop();
    const count = await this.cancelAllOrders();
    return count;
  }

  // ── Public API (for Telegram UI) ────────────────────────────────────────────

  async getStatus(): Promise<{ balance: number; openOrders: number; activeMarkets: number; uptimeMs: number }> {
    let balance = 0;
    try {
      const balWei = await this.auth.getOrderBuilder().balanceOf();
      balance = Number(balWei) / 1e18;
    } catch {}

    let openOrders = 0;
    try {
      const orders = await this.api.getOpenOrders();
      openOrders = orders.length;
    } catch {}

    const uptimeMs = this.running && this.startedAt > 0 ? Date.now() - this.startedAt : 0;
    return { balance, openOrders, activeMarkets: this.activeMarkets.length, uptimeMs };
  }

  async cancelAllOrders(): Promise<number> {
    const orders = await this.api.getOpenOrders();
    // Skip SELL orders — those are user-placed and should not be cancelled
    const buyOrders = orders.filter(o => !isSellOrder(o));
    if (buyOrders.length === 0) return 0;
    const ids = buyOrders.map(o => o.id);
    // Cancel in batches of 50 for reliability
    for (let i = 0; i < ids.length; i += 50) {
      await this.selfCancel(ids.slice(i, i + 50));
    }
    this.tracked.clear();
    // Prevent the bot from immediately re-placing orders on next tick
    this.cancelCooldownUntil = Date.now() + 30_000;
    return ids.length;
  }


  /** Returns outcomes the bot has orders on + blacklisted ones (for Telegram UI). */
  getActiveOutcomes(): { key: string; marketTitle: string; outcomeName: string }[] {
    const result: { key: string; marketTitle: string; outcomeName: string }[] = [];
    const seen = new Set<string>();

    const resolve = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      const [marketId, tokenId] = key.split(':');
      const market = this.activeMarkets.find(m => m.id === marketId);
      if (!market) return;
      const outcome = market.outcomes.find(o => o.onChainId === tokenId);
      const outcomeName = outcome?.name ?? outcome?.title ?? '?';
      result.push({ key, marketTitle: market.question || market.title, outcomeName });
    };

    // Active orders
    for (const [key] of this.tracked.entries()) resolve(key);

    // Blacklisted (may no longer have orders but still in activeMarkets)
    for (const key of getConfig().blacklist ?? []) resolve(key);

    return result;
  }

  /** Add an outcome key to the blacklist; cancel any existing order on it. */
  async blacklistOutcome(key: string): Promise<void> {
    const cfg = getConfig();
    const bl = cfg.blacklist ?? [];
    if (!bl.includes(key)) {
      updateConfig({ blacklist: [...bl, key] });
    }
    // Cancel existing order immediately
    const tracked = this.tracked.get(key);
    if (tracked) {
      await this.selfCancel([tracked.orderId]);
      this.tracked.delete(key);
      logger.info(`Blacklisted and cancelled order on ${key}`);
    }
  }

  /** Remove an outcome key from the blacklist. */
  unblacklistOutcome(key: string): void {
    const cfg = getConfig();
    const bl = cfg.blacklist ?? [];
    updateConfig({ blacklist: bl.filter(k => k !== key) });
  }

  /** Clear the entire blacklist. */
  clearBlacklist(): void {
    updateConfig({ blacklist: [] });
    logger.info('Blacklist cleared');
  }

  /** Cancel orders by IDs, recording them as self-cancelled so syncTracked won't flag them. */
  private async selfCancel(ids: string[]): Promise<void> {
    for (const id of ids) this.selfCancelledIds.add(id);
    await cancelOrders(this.api, ids);
  }

  // ── Main loop ───────────────────────────────────────────────────────────────

  private async loop(): Promise<void> {
    while (this.running) {
      const cfg = getConfig();
      try {
        await this.tick(cfg);
      } catch (err) {
        logger.error(`Unhandled tick error: ${(err as Error).message}`);
      }
      await sleep(cfg.pollIntervalMs);
    }
  }

  private async tick(cfg: BotConfig): Promise<void> {
    // Skip tick while cancel-all cooldown is active
    if (Date.now() < this.cancelCooldownUntil) {
      logger.debug(`Cancel cooldown active — skipping tick (${Math.ceil((this.cancelCooldownUntil - Date.now()) / 1000)}s left)`);
      return;
    }

    await this.auth.ensureAuthenticated();

    // Periodically check balance — stop bot if below orderAmountUsd
    if (Date.now() - this.lastBalanceCheck > this.BALANCE_CHECK_MS) {
      this.lastBalanceCheck = Date.now();
      try {
        const balWei = await this.auth.getOrderBuilder().balanceOf();
        const balUsd = Number(balWei) / 1e18;
        recordBalance(balUsd);
        if (balUsd < cfg.orderAmountUsd) {
          logger.warn(
            `Balance $${balUsd.toFixed(2)} < order size $${cfg.orderAmountUsd} — stopping bot`,
          );
          this.stop();
          return;
        }
      } catch (err) {
        logger.warn(`Balance check failed: ${(err as Error).message}`);
      }
    }

    if (Date.now() - this.lastMarketFetch > this.MARKET_CACHE_MS) {
      await this.refreshMarkets();
    }

    // ── 1. Fetch open orders ─────────────────────────────────────────────────
    let openOrders: OpenOrder[];
    try {
      openOrders = await this.api.getOpenOrders();
    } catch (err) {
      logger.error(`Cannot fetch open orders: ${(err as Error).message}`);
      return;
    }

    // ── Cancel orders on blacklisted outcomes ───────────────────────────────
    const blacklistSet = new Set(cfg.blacklist ?? []);
    if (blacklistSet.size > 0) {
      const blOrders = openOrders.filter(o => blacklistSet.has(orderKey(o.marketId, o.order.tokenId)) && !isSellOrder(o));
      if (blOrders.length > 0) {
        logger.info(`Cancelling ${blOrders.length} order(s) on blacklisted outcomes`);
        await this.selfCancel(blOrders.map(o => o.id));
        openOrders = openOrders.filter(o => !blacklistSet.has(orderKey(o.marketId, o.order.tokenId)));
      }
    }

    // Index open orders by id and by marketId:tokenId
    const byId = new Map<string, OpenOrder>(openOrders.map(o => [o.id, o]));
    const byKey = buildByKey(openOrders);

    // ── 2. Cancel orders on markets that are no longer active ────────────────
    await this.cancelStaleOrders(openOrders, byId, cfg);

    // ── 3. Sync tracked map with live API data ───────────────────────────────
    this.syncTracked(openOrders, byKey);

    // ── 4. Split markets into MONITOR (have orders) and DISCOVER (no orders) ─
    const activeIds = new Set(this.activeMarkets.map(m => m.id));
    const orderedMarketIds = new Set<string>();
    for (const key of byKey.keys()) {
      orderedMarketIds.add(key.split(':')[0]);
    }

    const monitorMarkets: FilteredMarket[] = [];
    const discoverMarkets: FilteredMarket[] = [];
    for (const market of this.activeMarkets) {
      if (orderedMarketIds.has(market.id)) {
        monitorMarkets.push(market);
      } else {
        discoverMarkets.push(market);
      }
    }

    // ── 4a. Build discover batch (round-robin) ──────────────────────────
    let discoverBatch: FilteredMarket[] = [];
    if (discoverMarkets.length > 0) {
      const start = this.discoverIndex % discoverMarkets.length;
      for (let i = 0; i < Math.min(this.DISCOVER_BATCH_SIZE, discoverMarkets.length); i++) {
        discoverBatch.push(discoverMarkets[(start + i) % discoverMarkets.length]);
      }
      this.discoverIndex = (start + discoverBatch.length) % discoverMarkets.length;
    }

    // ── 4b. Process MONITOR + DISCOVER concurrently ─────────────────────
    // Monitor markets have priority, discover fills remaining concurrency.
    const allToProcess = [...monitorMarkets, ...discoverBatch];
    await runConcurrent(allToProcess, this.CONCURRENCY, async (market) => {
      try {
        await this.processMarket(market, byKey, cfg);
      } catch (err) {
        logger.error(`[${market.id}] ${(err as Error).message}`);
      }
    });

    // Remove tracked entries for markets no longer active
    for (const key of [...this.tracked.keys()]) {
      const marketId = key.split(':')[0];
      if (!activeIds.has(marketId)) this.tracked.delete(key);
    }

    this.printStatus(openOrders, cfg);
  }

  // ── Startup status ──────────────────────────────────────────────────────────

  private async printStartupStatus(): Promise<void> {
    logger.info('Running startup checks…');

    // 1. Wallet balance (USDT)
    let balanceUsd = 0;
    try {
      const balWei = await this.auth.getOrderBuilder().balanceOf();
      balanceUsd = Number(balWei) / 1e18;
      logger.success(`Wallet connected — balance: $${balanceUsd.toFixed(2)} USDT`);
    } catch (err) {
      logger.warn(`Balance check failed: ${(err as Error).message}`);
    }

    // 2. Existing open orders
    let openOrderCount = 0;
    try {
      const orders = await this.api.getOpenOrders();
      openOrderCount = orders.length;
      logger.success(`Open orders: ${openOrderCount}`);
    } catch (err) {
      logger.warn(`Open orders check failed: ${(err as Error).message}`);
    }

    // 3. Existing positions
    let positionCount = 0;
    try {
      const positions = await this.api.getPositions();
      positionCount = positions.length;
      logger.success(`Open positions: ${positionCount}`);
    } catch (err) {
      logger.warn(`Positions check failed: ${(err as Error).message}`);
    }

    // 4. API connectivity (implicitly verified by auth — confirm here)
    logger.success('API connection: OK');

    const cfg = getConfig();
    logger.separator();
    logger.table([
      ['Wallet balance',    `$${balanceUsd.toFixed(2)} USDT`],
      ['Open orders',       openOrderCount],
      ['Open positions',    positionCount],
      ['Degen mode',        cfg.degenMode ? 'ON' : 'OFF'],
      ['Order size',        `$${cfg.orderAmountUsd}`],
      ['Bid price range',   `${cfg.minBidPriceCents}¢ – ${cfg.maxBidPriceCents}¢`],
      ['Liquidity anchor',  `$${cfg.minBestBidUsd}`],
      ['Order book pos',    cfg.orderBookPosition],
      ['Min days',          cfg.minDaysToExpiration],
      ['Min volume',        `$${cfg.minVolumeAllTime}`],
    ]);
    logger.separator();
  }

  // ── Market refresh ──────────────────────────────────────────────────────────

  private async refreshMarkets(): Promise<void> {
    // Invalidate stats cache for markets where we have orders —
    // ensures filter decisions use fresh data, not 30-min-old cache
    const trackedMarketIds = [...new Set([...this.tracked.keys()].map(k => k.split(':')[0]))];
    if (trackedMarketIds.length > 0) {
      invalidateStatsCache(trackedMarketIds);
    }

    const cfg = getConfig();
    this.activeMarkets = await fetchAndFilterMarkets(this.api, cfg);
    this.lastMarketFetch = Date.now();

    // Clear stale warnings for markets that are back in activeMarkets
    const activeIds = new Set(this.activeMarkets.map(m => m.id));
    for (const id of this.staleWarned) {
      if (activeIds.has(id)) this.staleWarned.delete(id);
    }

    logger.separator();
    logger.success(`НАШЕЛ ${this.activeMarkets.length} ПОДХОДЯЩИХ МАРКЕТОВ`);
    logger.separator();
  }

  // ── Cancel stale orders ──────────────────────────────────────────────────────

  private async cancelStaleOrders(
    openOrders: OpenOrder[],
    byId: Map<string, OpenOrder>,
    cfg: BotConfig,
  ): Promise<void> {
    const activeIds = new Set(this.activeMarkets.map(m => m.id));

    // Collect stale market IDs (have orders but not in activeMarkets)
    const staleMarketIds = new Set<string>();
    for (const order of openOrders) {
      if (!activeIds.has(order.marketId)) {
        staleMarketIds.add(order.marketId);
      }
    }
    for (const key of this.tracked.keys()) {
      const marketId = key.split(':')[0];
      if (!activeIds.has(marketId)) staleMarketIds.add(marketId);
    }

    if (staleMarketIds.size === 0) return;

    // Grace period: first time a market is stale → warn and skip.
    // Only cancel on the 2nd consecutive detection (after next refresh
    // with fresh stats data confirms the market still doesn't qualify).
    const cancelIds: string[] = [];
    const warnIds: string[] = [];

    for (const marketId of staleMarketIds) {
      if (this.staleWarned.has(marketId)) {
        // 2nd time — confirmed stale, cancel (but skip SELL orders)
        for (const order of openOrders) {
          if (order.marketId === marketId && !isSellOrder(order)) cancelIds.push(order.id);
        }
        this.staleWarned.delete(marketId);
        logger.info(`Stale order confirmed (2nd refresh): market ${marketId}`);
      } else {
        // 1st time — warn, invalidate cache, wait for next refresh
        this.staleWarned.add(marketId);
        warnIds.push(marketId);
      }
    }

    if (warnIds.length > 0) {
      // Invalidate stats so next refreshMarkets gets fresh data
      invalidateStatsCache(warnIds);
      // Force an early refresh on next tick
      this.lastMarketFetch = 0;
      logger.debug(`Stale warning for ${warnIds.length} markets — will re-verify on next refresh`);
    }

    if (cancelIds.length > 0) {
      await this.selfCancel(cancelIds);
    }
  }

  // ── Sync tracked map ─────────────────────────────────────────────────────────

  private syncTracked(openOrders: OpenOrder[], byKey: Map<string, OpenOrder>): void {
    // Update lastAmountFilled for live orders
    for (const [key, t] of this.tracked.entries()) {
      const live = byKey.get(key);
      if (live && live.id === t.orderId) {
        t.lastAmountFilled = live.amountFilled ?? '0';
      }
    }

    // Remove tracked entries for orders that are no longer open
    for (const [key, t] of this.tracked.entries()) {
      const live = byKey.get(key);
      if (!live || live.id !== t.orderId) {
        if (this.selfCancelledIds.has(t.orderId)) {
          this.selfCancelledIds.delete(t.orderId);
        } else if (t.ownedByBot) {
          const filled = parseFloat(t.lastAmountFilled || '0');
          if (filled > 0) {
            logger.info(`Order ${t.orderId} on market ${key.split(':')[0]} was filled (amount: ${t.lastAmountFilled})`);
          } else {
            logger.info(`Order ${t.orderId} on market ${key.split(':')[0]} disappeared externally (amountFilled=0)`);
          }
        } else {
          logger.debug(`Adopted order ${t.orderId} disappeared (not bot-placed) — ignoring`);
        }
        this.tracked.delete(key);
      }
    }

    // Clean up selfCancelledIds for orders that are no longer relevant
    if (this.selfCancelledIds.size > 100) {
      this.selfCancelledIds.clear();
    }

    // Add any open orders we don't yet track (e.g. after restart)
    // These are "adopted" — not placed by the bot in this session
    // Skip SELL orders — those are user-placed and should not be managed
    for (const [key, order] of byKey.entries()) {
      if (!this.tracked.has(key) && !isSellOrder(order)) {
        this.tracked.set(key, {
          orderId: order.id,
          pricePerShare: derivePrice(order.order.makerAmount, order.order.takerAmount),
          ownedByBot: false,
          lastAmountFilled: order.amountFilled ?? '0',
        });
      }
    }

  }

  // ── Process a single market ───────────────────────────────────────────────────

  private async processMarket(
    market: FilteredMarket,
    byKey: Map<string, OpenOrder>,
    cfg: BotConfig,
  ): Promise<void> {
    const yesTokenId = getYesTokenId(market);
    if (!yesTokenId) {
      logger.warn(`No YES tokenId for market ${market.id}`);
      return;
    }

    // Fetch orderbook
    let ob;
    try {
      ob = await this.api.getOrderbook(market.id);
    } catch (err) {
      logger.debug(`Orderbook fetch failed [${market.id}]: ${(err as Error).message}`);
      return;
    }

    // ── Compute targets ────────────────────────────────────────────────────
    const yesResult = calcTargetBid(ob, cfg.orderBookPosition, market, cfg.minBestBidUsd);
    const targetPrice = yesResult.price;
    const { totalBidUsd, mid, bestAsk: yesBestAsk } = yesResult;

    const noTokenId = getNoTokenId(market);
    const noResult = calcNoTargetBid(ob, cfg.orderBookPosition, market, cfg.minBestBidUsd);
    const noTargetPrice = noResult.price;
    const noBestAsk = noResult.bestAsk;

    if (targetPrice === null && noTargetPrice === null) {
      logger.debug(
        `Skip [${market.id}] no valid target for either side` +
        (ob.bids.length === 0 ? ' (empty orderbook)' : ` (bid liq $${totalBidUsd.toFixed(0)})`),
      );
      await this.cancelMarketOrdersBothSides(market, yesTokenId, byKey);
      return;
    }

    if (cfg.tradeBothSides) {
      // ── YES side ────────────────────────────────────────────────────────────
      if (targetPrice !== null) {
        await this.ensureOrder(market, yesTokenId, Side.BUY, targetPrice, yesBestAsk, byKey, cfg);
      } else {
        await this.cancelMarketOrders(market, yesTokenId, byKey);
      }

      // ── NO side (for extreme markets only) ──────────────────────────────────
      if (mid !== null && isExtreme(mid)) {
        if (noTokenId && noTargetPrice !== null) {
          await this.ensureOrder(market, noTokenId, Side.BUY, noTargetPrice, noBestAsk, byKey, cfg);
        } else if (noTokenId) {
          await this.cancelMarketOrders(market, noTokenId, byKey);
        }
      }
    } else {
      // ── Bid price range filter + smart side selection ───────────────────────
      //
      // The price range (minBidPriceCents / maxBidPriceCents) checks BOTH sides
      // independently. Whichever side's best bid falls within the range gets
      // traded. This lets the range act as both a market filter AND a side
      // selector — e.g. maxBidPriceCents=5 automatically picks the cheap YES
      // side on markets like "Italy 2%" without needing degenMode.
      //
      // When the price range is disabled (0–100) or both sides are in range,
      // fall back to the degenMode / dominant-side logic.

      const yesBid = ob.bids[0]?.[0] ?? 0;
      const noBid = 1 - (ob.asks[0]?.[0] ?? 1);
      const yesCents = yesBid * 100;
      const noCents = noBid * 100;

      const hasPriceFilter = cfg.minBidPriceCents > 0 || cfg.maxBidPriceCents < 100;
      const yesInRange = yesCents >= cfg.minBidPriceCents && yesCents <= cfg.maxBidPriceCents;
      const noInRange  = noCents >= cfg.minBidPriceCents && noCents <= cfg.maxBidPriceCents;

      let tradeYes: boolean;

      if (hasPriceFilter && !yesInRange && !noInRange) {
        logger.debug(
          `Skip [${market.id}] YES ${yesCents.toFixed(2)}¢ / NO ${noCents.toFixed(2)}¢ outside [${cfg.minBidPriceCents}¢–${cfg.maxBidPriceCents}¢]`,
        );
        await this.cancelMarketOrdersBothSides(market, yesTokenId, byKey);
        return;
      } else if (hasPriceFilter && yesInRange && !noInRange) {
        tradeYes = true;
      } else if (hasPriceFilter && !yesInRange && noInRange) {
        tradeYes = false;
      } else {
        // Both in range (or no price filter) — use degenMode logic
        const dominantIsYes = mid === null || mid >= 0.5;
        tradeYes = cfg.degenMode ? !dominantIsYes : dominantIsYes;
      }

      const modeTag = cfg.degenMode ? ' [degen]' : '';

      if (tradeYes) {
        if (targetPrice !== null) {
          logger.debug(`[${market.id}] mid=${mid?.toFixed(2) ?? '?'} YES=${yesCents.toFixed(1)}¢ → YES side${modeTag}`);
          await this.ensureOrder(market, yesTokenId, Side.BUY, targetPrice, yesBestAsk, byKey, cfg);
        } else {
          // YES selected but no target — cancel YES orders
          logger.debug(`[${market.id}] YES selected but no valid target — cancel`);
          await this.cancelMarketOrders(market, yesTokenId, byKey);
        }
      } else {
        if (noTokenId && noTargetPrice !== null) {
          logger.debug(`[${market.id}] mid=${mid?.toFixed(2)} NO=${noCents.toFixed(1)}¢ → NO side${modeTag}`);
          await this.ensureOrder(market, noTokenId, Side.BUY, noTargetPrice, noBestAsk, byKey, cfg);
        } else {
          // NO selected but no target — cancel NO orders
          logger.debug(`[${market.id}] NO selected but no valid target — cancel`);
          if (noTokenId) await this.cancelMarketOrders(market, noTokenId, byKey);
        }
      }
    }
  }

  // ── Ensure an order exists at the right price ─────────────────────────────────

  private async ensureOrder(
    market: Market,
    tokenId: string,
    side: Side,
    initialTarget: number,
    bestAsk: number | null,
    byKey: Map<string, OpenOrder>,
    cfg: BotConfig,
  ): Promise<void> {
    let targetPrice = initialTarget;
    const key = orderKey(market.id, tokenId);

    // Skip blacklisted outcomes
    if ((cfg.blacklist ?? []).includes(key)) return;

    const existing = byKey.get(key);
    const tick = tickSize(market);
    const SAFETY_TICKS = 2;

    // ── Safety gate: never place a BUY at or above the best ask ──────────────
    if (side === Side.BUY && bestAsk !== null && targetPrice >= bestAsk) {
      logger.warn(
        `[${market.id}] BUY ${targetPrice.toFixed(4)} >= bestAsk ${bestAsk.toFixed(4)} — skipping`,
      );
      return;
    }

    if (existing) {
      const currentPrice = derivePrice(existing.order.makerAmount, existing.order.takerAmount);

      // ── Smart reposition logic ────────────────────────────────────────────────
      //
      // Points rules (from predict.fun):
      //   1. Orders earn points every minute they sit in the book
      //   2. Orders CLOSER to market rate earn MORE points
      //   3. Max spread ±6¢ — beyond that, no points at all
      //
      // We reposition in three cases:
      //   DANGER  — ask is approaching our order (danger of being filled)
      //   CLOSER  — market moved, better position available (more points)
      //   EXPOSED — wall/anchor shifted down, order is above the wall
      //             and no longer protected by liquidity
      //
      // We HOLD when the drift is small (< REPOSITION_TICKS) to avoid
      // resetting the points clock for marginal improvements.

      const REPOSITION_TICKS = 2;

      const inDanger = bestAsk !== null && currentPrice > bestAsk - SAFETY_TICKS * tick;
      const driftTicks = (targetPrice - currentPrice) / tick;
      const betterPositionAvailable = driftTicks >= REPOSITION_TICKS;
      const tooExposed = driftTicks <= -REPOSITION_TICKS;

      if (!inDanger && !betterPositionAvailable && !tooExposed) {
        logger.debug(
          `Order HOLD [${market.id}] @ ${currentPrice.toFixed(4)}` +
          (bestAsk !== null ? ` (${((bestAsk - currentPrice) / tick).toFixed(0)} ticks from ask)` : '') +
          ` drift=${driftTicks.toFixed(1)} ticks`,
        );
        return;
      }

      // ── Pre-flight: find a valid replacement price ────────────────────────
      const MIN_SHARES = 100;
      const precision = market.decimalPrecision ?? 2;
      const factor = Math.pow(10, precision);

      let replacementPrice = targetPrice;
      let replacementShares = cfg.orderAmountUsd / (Math.floor(replacementPrice * factor) / factor);

      // If target gives < 100 shares, compute the max price that yields ≥ 100.
      // But don't fall back too far — if the fallback is more than 50% below
      // target, the order would be far from the orderbook action (no points).
      if (replacementShares < MIN_SHARES) {
        const fallback = roundPrice(Math.floor((cfg.orderAmountUsd / MIN_SHARES) * factor) / factor, market);
        const fallbackSafe = bestAsk === null || fallback < bestAsk - SAFETY_TICKS * tick;
        const fallbackTooFar = fallback < targetPrice * 0.5;
        if (fallback >= tick && fallbackSafe && !fallbackTooFar) {
          replacementPrice = fallback;
          replacementShares = cfg.orderAmountUsd / (Math.floor(fallback * factor) / factor);
          logger.debug(
            `[${market.id}] target ${(targetPrice * 100).toFixed(2)}¢ → fallback ${(fallback * 100).toFixed(2)}¢ (${replacementShares.toFixed(0)} shares)`,
          );
        } else {
          // No valid replacement exists — cancel
          logger.debug(
            `[${market.id}] no valid replacement: target ${(targetPrice * 100).toFixed(2)}¢ → ${(cfg.orderAmountUsd / (Math.floor(targetPrice * factor) / factor)).toFixed(0)} shares, ` +
            `fallback ${(fallback * 100).toFixed(2)}¢ ${fallbackTooFar ? 'too far from target' : 'unsafe'} — cancelling`,
          );
          await this.selfCancel([existing.id]);
          byKey.delete(key);
          this.tracked.delete(key);
          return;
        }
      }

      const reason = inDanger ? 'DANGER↓' : tooExposed ? 'EXPOSED↓' : 'CLOSER↑';
      logger.order(
        'REPOSITION',
        market.title,
        replacementPrice,
        cfg.orderAmountUsd,
        parseFloat(existing.rewardEarningRate || '0') > 0,
      );
      logger.debug(`[${market.id}] reposition reason: ${reason}, drift=${driftTicks.toFixed(1)} ticks`);

      // Check if replacement is the same as current — no point in cancel+replace
      const currentRounded = roundPrice(currentPrice, market);
      const replacementRounded = roundPrice(replacementPrice, market);
      if (currentRounded === replacementRounded) {
        logger.debug(`[${market.id}] replacement = current ${(currentPrice * 100).toFixed(2)}¢ — HOLD`);
        return;
      }

      await this.selfCancel([existing.id]);
      byKey.delete(key);
      this.tracked.delete(key);
      // Fall through to placement below with replacementPrice
      targetPrice = replacementPrice;
    }

    // Check minimum shares — below 100, no points are earned.
    // For NEW orders (no existing), just skip — don't place at a low fallback price
    // far from the orderbook action. The fallback logic above only applies to
    // repositioning existing orders (to avoid cancel-without-replace).
    {
      const MIN_SHARES_CHECK = 100;
      const prec = market.decimalPrecision ?? 2;
      const f = Math.pow(10, prec);
      const pr = Math.floor(targetPrice * f) / f;
      const sh = cfg.orderAmountUsd / pr;
      if (sh < MIN_SHARES_CHECK) {
        logger.debug(
          `[${market.id}] Skip new order: ${sh.toFixed(0)} shares < ${MIN_SHARES_CHECK} min at ${(pr * 100).toFixed(2)}¢ ($${cfg.orderAmountUsd})`,
        );
        return;
      }
    }
    const amountUsd = cfg.orderAmountUsd;

    // Place new order at target (position N from best bid)
    const intent: PlaceIntent = {
      marketId: market.id,
      tokenId,
      side,
      pricePerShare: targetPrice,
      amountUsd,
    };

    const hash = await placeOrder(
      this.api,
      this.auth.getOrderBuilder(),
      market,
      intent,
      this.auth.getAddress(),
    );

    if (hash) {
      this.tracked.set(key, { orderId: hash, pricePerShare: targetPrice, ownedByBot: true, lastAmountFilled: '0' });
    }
  }

  // ── Cancel all orders for both sides of a market ─────────────────────────────

  private async cancelMarketOrdersBothSides(
    market: Market,
    yesTokenId: string,
    byKey: Map<string, OpenOrder>,
  ): Promise<void> {
    await this.cancelMarketOrders(market, yesTokenId, byKey);
    const noTokenId = getNoTokenId(market);
    if (noTokenId) {
      await this.cancelMarketOrders(market, noTokenId, byKey);
    }
  }

  // ── Cancel all orders for a market / token ────────────────────────────────────

  private async cancelMarketOrders(
    market: Market,
    tokenId: string,
    byKey: Map<string, OpenOrder>,
  ): Promise<void> {
    const key = orderKey(market.id, tokenId);
    const existing = byKey.get(key);
    if (!existing) return;
    // Don't cancel SELL orders — those are user-placed
    if (isSellOrder(existing)) return;
    logger.order('CANCEL', market.title, parseFloat(existing.pricePerShare ?? '0'), 0);
    await this.selfCancel([existing.id]);
    byKey.delete(key);
    this.tracked.delete(key);
  }

  // ── Status display ───────────────────────────────────────────────────────────

  private printStatus(openOrders: OpenOrder[], cfg: BotConfig): void {
    const earning = openOrders.filter(o => parseFloat(o.rewardEarningRate || '0') > 0);
    logger.separator();
    // Count monitored vs discover markets
    const orderedIds = new Set(openOrders.map(o => o.marketId));
    const monitored = this.activeMarkets.filter(m => orderedIds.has(m.id)).length;

    logger.table([
      ['Active markets',    `${this.activeMarkets.length} (monitor: ${monitored}, discover: ${this.activeMarkets.length - monitored})`],
      ['Open orders',       openOrders.length],
      ['Earning points',    `${earning.length} / ${openOrders.length}`],
      ['Degen mode',        cfg.degenMode ? 'ON' : 'OFF'],
      ['Order book pos',    cfg.orderBookPosition],
      ['Order size',        `$${cfg.orderAmountUsd}`],
      ['Bid price range',   `${cfg.minBidPriceCents}¢ – ${cfg.maxBidPriceCents}¢`],
      ['Liquidity anchor',  `$${cfg.minBestBidUsd}`],
      ['Poll interval',     `${cfg.pollIntervalMs / 1000}s`],
    ]);
    logger.separator();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function orderKey(marketId: string, tokenId: string): string {
  return `${marketId}:${tokenId}`;
}

/** SELL side = 1 in the SDK enum */
function isSellOrder(order: OpenOrder): boolean {
  return order.order.side === 1;
}

function buildByKey(orders: OpenOrder[]): Map<string, OpenOrder> {
  const map = new Map<string, OpenOrder>();
  for (const o of orders) {
    // Skip SELL orders — those are user-placed and must never be managed/cancelled by the bot
    if (isSellOrder(o)) continue;
    map.set(orderKey(o.marketId, o.order.tokenId), o);
  }
  return map;
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/** Process items with bounded concurrency. */
async function runConcurrent<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let i = 0;
  const next = async (): Promise<void> => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
}

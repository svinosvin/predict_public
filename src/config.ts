import * as fs from 'fs';
import * as path from 'path';
import { BotConfig } from './types';
import { logger } from './logger';

const CONFIG_PATH = path.join(__dirname, '..', 'config.json');

const DEFAULTS: BotConfig = {
  orderBookPosition: 3,
  minBestBidUsd: 1500,
  minDaysToExpiration: 9,
  minVolumeAllTime: 10000,
  minVolume24h: 0,
  onlyPointsMarkets: true,
  tradeBothSides: false,
  degenMode: true,
  minBidPriceCents: 0,
  maxBidPriceCents: 100,
  orderAmountUsd: 13,
  pollIntervalMs: 7000,
  categories: ['all'],
  markets: {},
  blacklist: [],
};

let current: BotConfig = { ...DEFAULTS };

export function loadConfig(): BotConfig {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    // Strip comment keys (keys starting with _)
    const parsed = JSON.parse(raw);
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!k.startsWith('_')) cleaned[k] = v;
    }
    // Clean nested markets object too
    if (cleaned.markets && typeof cleaned.markets === 'object') {
      const m = cleaned.markets as Record<string, unknown>;
      const cleanMarkets: Record<string, { enabled: boolean }> = {};
      for (const [k, v] of Object.entries(m)) {
        if (!k.startsWith('_')) cleanMarkets[k] = v as { enabled: boolean };
      }
      cleaned.markets = cleanMarkets;
    }
    current = { ...DEFAULTS, ...cleaned };
    validate(current);
    return current;
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULTS, null, 2));
      logger.warn(`config.json not found — created with defaults at ${CONFIG_PATH}`);
      current = { ...DEFAULTS };
      return current;
    }
    throw new Error(`Failed to load config: ${(err as Error).message}`);
  }
}

function validate(cfg: BotConfig): void {
  if (cfg.orderBookPosition < 1 || cfg.orderBookPosition > 5) {
    throw new Error('orderBookPosition must be 1–5');
  }
  if (cfg.orderAmountUsd <= 0) {
    throw new Error('orderAmountUsd must be positive');
  }
  if (cfg.pollIntervalMs < 5000) {
    throw new Error('pollIntervalMs must be >= 5000');
  }
}

export function getConfig(): BotConfig {
  return current;
}

export function getDefaults(): BotConfig {
  return { ...DEFAULTS };
}

/** Check if user-configurable settings match defaults (ignores markets/blacklist). */
export function isDefaultConfig(): boolean {
  const keys: (keyof BotConfig)[] = [
    'orderBookPosition', 'minBestBidUsd', 'minDaysToExpiration',
    'minVolumeAllTime', 'minVolume24h', 'onlyPointsMarkets',
    'tradeBothSides', 'degenMode', 'minBidPriceCents',
    'maxBidPriceCents', 'orderAmountUsd', 'pollIntervalMs',
  ];
  for (const k of keys) {
    if (current[k] !== DEFAULTS[k]) return false;
  }
  // Compare categories
  const curCats = [...current.categories].sort().join(',');
  const defCats = [...DEFAULTS.categories].sort().join(',');
  return curCats === defCats;
}

export function updateConfig(patch: Partial<BotConfig>): void {
  const merged = { ...current, ...patch };
  validate(merged);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2));
  // fs.watch will trigger hot-reload automatically
}

export function watchConfig(onChange: (cfg: BotConfig) => void): void {
  let debounce: ReturnType<typeof setTimeout> | null = null;
  fs.watch(CONFIG_PATH, () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      try {
        const cfg = loadConfig();
        onChange(cfg);
      } catch (e) {
        logger.error(`Config reload failed: ${(e as Error).message}`);
      }
    }, 500);
  });
}

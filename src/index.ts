import * as dotenv from 'dotenv';
dotenv.config();

import { PredictApi } from './api';
import { AuthManager } from './auth';
import { Bot } from './bot';
import { loadConfig, watchConfig } from './config';
import { TelegramUI } from './telegram';
import { logger } from './logger';

async function main(): Promise<void> {
  const apiKey = process.env.API_KEY;
  const privateKey = process.env.PRIVATE_KEY;

  if (!apiKey) {
    logger.error('API_KEY is not set. Copy .env.example → .env and fill in your credentials.');
    process.exit(1);
  }
  if (!privateKey) {
    logger.error('PRIVATE_KEY is not set.');
    process.exit(1);
  }

  const predictAccount = process.env.PREDICT_ACCOUNT || undefined;

  // Load and watch config
  loadConfig();
  watchConfig(cfg => {
    logger.info(
      `Config reloaded — position: ${cfg.orderBookPosition}, ` +
      `amount: $${cfg.orderAmountUsd}, ` +
      `poll: ${cfg.pollIntervalMs / 1000}s`,
    );
  });

  const api = new PredictApi(apiKey);

  // Connectivity check before anything else
  await api.preflight();

  const auth = new AuthManager(api, privateKey, predictAccount);
  const bot = new Bot(api, auth);

  // Telegram UI (optional — needs TELEGRAM_BOT_TOKEN in .env)
  const telegramUI = new TelegramUI(bot);
  telegramUI.start();

  // Graceful shutdown
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`Received ${signal} — shutting down…`);
    bot.stop();
    setTimeout(() => process.exit(0), 1500);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  try {
    await bot.start();
  } catch (err) {
    logger.error(`Fatal: ${(err as Error).message}`);
    process.exit(1);
  }
}

main();

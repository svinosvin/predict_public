/**
 * One-time setup: approve USDT spending for CTF Exchange contracts.
 * Run once before starting the bot:  npx ts-node src/setup.ts
 * Costs a small amount of BNB gas (~4 on-chain transactions).
 */
import * as dotenv from 'dotenv';
dotenv.config();

import { PredictApi } from './api';
import { AuthManager } from './auth';
import { logger } from './logger';

async function main(): Promise<void> {
  const apiKey = process.env.API_KEY;
  const privateKey = process.env.PRIVATE_KEY;
  if (!apiKey || !privateKey) {
    logger.error('API_KEY and PRIVATE_KEY must be set in .env');
    process.exit(1);
  }

  const predictAccount = process.env.PREDICT_ACCOUNT || undefined;
  const api = new PredictApi(apiKey);
  const auth = new AuthManager(api, privateKey, predictAccount);

  await auth.init();
  logger.info('Setting USDT exchange approvals (one-time on-chain setup)…');
  await auth.setApprovals();
  logger.success('Done. You can now run the bot normally.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

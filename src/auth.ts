import { Wallet } from 'ethers';
import { OrderBuilder, ChainId } from '@predictdotfun/sdk';
import { PredictApi } from './api';
import { logger } from './logger';

export class AuthManager {
  private jwt = '';
  private jwtExpiresAt = 0;
  private orderBuilder!: OrderBuilder;
  private wallet!: Wallet;

  constructor(
    private readonly api: PredictApi,
    private readonly privateKey: string,
    private readonly predictAccount?: string,
  ) {}

  async init(): Promise<void> {
    this.wallet = new Wallet(this.privateKey);
    const chainId =
      process.env.USE_TESTNET === 'true' ? ChainId.BnbTestnet : ChainId.BnbMainnet;

    if (this.predictAccount) {
      this.orderBuilder = await OrderBuilder.make(chainId, this.wallet, {
        predictAccount: this.predictAccount,
      });
      logger.info(`Wallet (Predict Account): ${this.predictAccount}`);
    } else {
      this.orderBuilder = await OrderBuilder.make(chainId, this.wallet);
      logger.info(`Wallet (EOA): ${this.wallet.address}`);
    }
  }

  /** Address used as `maker` / `signer` in orders */
  getAddress(): string {
    return this.predictAccount ?? this.wallet.address;
  }

  getOrderBuilder(): OrderBuilder {
    return this.orderBuilder;
  }

  /** Re-authenticate only if JWT is missing or about to expire */
  async ensureAuthenticated(): Promise<void> {
    if (this.jwt && Date.now() < this.jwtExpiresAt) return;
    await this.authenticate();
  }

  /** Ensure USDT allowances are set for all CTF Exchange contracts */
  async setApprovals(): Promise<void> {
    logger.info('Checking USDT exchange approvals…');
    try {
      const result = await this.orderBuilder.setApprovals();
      logger.debug(`setApprovals result: ${JSON.stringify(result)}`);
      if (result.success) {
        logger.success('Exchange approvals OK');
      } else {
        logger.warn(`Some approvals may have failed — check wallet BNB balance for gas. Result: ${JSON.stringify(result)}`);
      }
    } catch (err) {
      logger.warn(`Approval check failed: ${(err as Error).message}`);
    }
  }

  async authenticate(): Promise<void> {
    logger.info('Authenticating…');
    const message = await this.api.getAuthMessage();
    // Smart wallet: use Kernel ERC-1271 wrapped signature (0x01 + validator + eoa_sig)
    // EOA: plain personal_sign
    const signature = this.predictAccount
      ? await this.orderBuilder.signPredictAccountMessage(message)
      : await this.wallet.signMessage(message);
    const token = await this.api.authenticate(this.getAddress(), message, signature);
    this.jwt = token;
    this.api.setJwt(token);
    // Treat as valid for 23 h (tokens typically last 24 h)
    this.jwtExpiresAt = Date.now() + 23 * 60 * 60 * 1000;
    logger.success('Authenticated');
  }
}

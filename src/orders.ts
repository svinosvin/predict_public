import { OrderBuilder, Side } from '@predictdotfun/sdk';
import { parseEther } from 'ethers';
import { Market } from './types';
import { PredictApi } from './api';
import { logger } from './logger';

export interface PlaceIntent {
  marketId: string;
  tokenId: string;
  side: Side;
  pricePerShare: number;
  amountUsd: number;
}

/**
 * Build, sign and submit a LIMIT order.
 * Returns the order hash on success, null on failure.
 */
export async function placeOrder(
  api: PredictApi,
  ob: OrderBuilder,
  market: Market,
  intent: PlaceIntent,
  signerAddress: string,
): Promise<string | null> {
  try {
    // Use the market's decimal precision (e.g. 2 → 0.55, 3 → 0.552)
    const precision = market.decimalPrecision ?? 2;
    const factor = Math.pow(10, precision);

    // BUY: always floor — rounding UP could cross the spread and fill as taker!
    // SELL: always ceil — rounding DOWN would sell below intended price.
    const priceUnits = intent.side === Side.BUY
      ? Math.floor(intent.pricePerShare * factor)
      : Math.ceil(intent.pricePerShare * factor);

    if (priceUnits <= 0 || priceUnits >= factor) {
      logger.debug(`[${market.id}] Price ${priceUnits}/${factor} out of range — skipping`);
      return null;
    }

    const priceRounded = priceUnits / factor;
    const quantity = intent.amountUsd / priceRounded;

    // Convert to Wei: priceUnits × 10^(18 - precision) = exact Wei
    const pricePerShareWei = BigInt(priceUnits) * BigInt(10 ** (18 - precision));
    const quantityWei = parseEther(quantity.toFixed(18));

    const amounts = ob.getLimitOrderAmounts({
      side: intent.side,
      pricePerShareWei,
      quantityWei,
    });
    const { makerAmount, takerAmount, pricePerShare: actualPriceWei } = amounts;

    // Safety: verify SDK didn't adjust price upward for BUY orders.
    if (intent.side === Side.BUY && actualPriceWei > pricePerShareWei) {
      logger.warn(
        `[${market.id}] SDK adjusted BUY price UP: ${priceRounded} → ` +
        `${Number(actualPriceWei) / 1e18} — skipping order (would cross spread)`,
      );
      return null;
    }

    const order = ob.buildOrder('LIMIT', {
      maker: signerAddress,
      signer: signerAddress,
      side: intent.side,
      tokenId: intent.tokenId,
      makerAmount,
      takerAmount,
      nonce: 0n,  // Must start from 0 unless incremented on-chain
      feeRateBps: market.feeRateBps,
    });

    const typedData = ob.buildTypedData(order, {
      isNegRisk: market.isNegRisk,
      isYieldBearing: market.isYieldBearing,
    });

    const signed = await ob.signTypedDataOrder(typedData);
    const hash = ob.buildTypedDataHash(typedData);

    const payload = {
      data: {
        pricePerShare: actualPriceWei.toString(),
        strategy: 'LIMIT',
        isFillOrKill: false,
        order: {
          hash,
          salt: signed.salt.toString(),
          maker: signed.maker,
          signer: signed.signer,
          taker: signed.taker,
          tokenId: signed.tokenId.toString(),
          makerAmount: signed.makerAmount.toString(),
          takerAmount: signed.takerAmount.toString(),
          expiration: signed.expiration.toString(),
          nonce: signed.nonce.toString(),
          feeRateBps: signed.feeRateBps.toString(),
          side: Number(signed.side),
          signatureType: Number(signed.signatureType),
          signature: signed.signature,
        },
      },
    };

    logger.debug(`Order payload: ${JSON.stringify(payload)}`);
    const result = await api.placeOrder(payload);
    logger.order('PLACE', market.title, intent.pricePerShare, intent.amountUsd);
    return result.orderHash;
  } catch (err: unknown) {
    logger.error(`Failed to place order [${market.id}]: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Remove orders from the orderbook via the fast off-chain endpoint.
 */
export async function cancelOrders(api: PredictApi, ids: string[]): Promise<void> {
  if (!ids.length) return;
  try {
    await api.removeOrders(ids);
    logger.debug(`Cancelled order IDs: ${ids.join(', ')}`);
  } catch (err: unknown) {
    logger.error(`Failed to cancel orders: ${(err as Error).message}`);
  }
}

/**
 * Derive pricePerShare from raw order amounts.
 * Both amounts are in the SDK's 1e18 Wei scale, so the ratio gives the price (0–1).
 * For BUY: makerAmount = price × qty (USDT-side), takerAmount = qty (share-side).
 */
export function derivePrice(makerAmount: string, takerAmount: string): number {
  const ma = BigInt(makerAmount);
  const ta = BigInt(takerAmount);
  if (ta === 0n) return 0;
  // price = ma / ta  (both in Wei, ratio is unit-less)
  return Number((ma * 10000n) / ta) / 10000;
}

import axios, { AxiosInstance, AxiosError } from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { Market, MarketStats, Orderbook, OpenOrder } from './types';
import { logger } from './logger';

const BASE_URL =
  process.env.USE_TESTNET === 'true'
    ? 'https://api-testnet.predict.fun'
    : 'https://api.predict.fun';

/**
 * Build proxy agent from PROXY_URL env var.
 * Supports http/https/socks5 proxies:
 *   http://user:pass@host:port
 *   socks5://user:pass@host:port
 */
function buildProxyAgent(): HttpsProxyAgent<string> | SocksProxyAgent | undefined {
  const url = process.env.PROXY_URL;
  if (!url) return undefined;
  if (url.startsWith('socks')) {
    return new SocksProxyAgent(url);
  }
  return new HttpsProxyAgent(url);
}

// ≈6 req/s — slightly above 240 req/min average but well within burst capacity.
// The 429 retry logic handles occasional rate-limit hits gracefully.
// Reservation-style: each caller reserves a time-slot so parallel calls
// stagger automatically instead of serialising behind a single await.
const MIN_REQUEST_INTERVAL_MS = 150;
let nextAllowedAt = 0;

async function rateLimit(): Promise<void> {
  const now = Date.now();
  const fireAt = Math.max(now, nextAllowedAt);
  nextAllowedAt = fireAt + MIN_REQUEST_INTERVAL_MS;
  const wait = fireAt - now;
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}

export class PredictApi {
  private http: AxiosInstance;
  private jwt = '';

  constructor(private readonly apiKey: string) {
    const agent = buildProxyAgent();
    if (agent) {
      logger.info(`Using proxy: ${process.env.PROXY_URL!.replace(/\/\/.*@/, '//***@')}`);
    }
    this.http = axios.create({
      baseURL: BASE_URL,
      timeout: 60_000,
      headers: {
        'x-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      ...(agent ? { httpAgent: agent, httpsAgent: agent } : {}),
    });
  }

  /** Connectivity check — call before starting the bot. */
  async preflight(): Promise<void> {
    logger.info('Preflight check: connecting to predict.fun API…');
    try {
      const { data } = await this.getMarketsPage(1);
      logger.success(`Preflight OK — API reachable (${data.length} market(s) in response)`);
    } catch (err) {
      const msg = (err as Error).message;
      throw new Error(`Preflight FAILED — cannot reach API: ${msg}`);
    }
  }

  setJwt(token: string): void {
    this.jwt = token;
  }

  // ── Internal request helper ───────────────────────────────────────────────

  private async req<T>(
    method: 'get' | 'post',
    path: string,
    body?: unknown,
    auth = false,
    attempt = 0,
  ): Promise<T> {
    await rateLimit();
    const headers: Record<string, string> = {};
    if (auth && this.jwt) headers['Authorization'] = `Bearer ${this.jwt}`;

    try {
      const res =
        method === 'get'
          ? await this.http.get<T>(path, { headers })
          : await this.http.post<T>(path, body, { headers });
      return res.data;
    } catch (err) {
      const ae = err as AxiosError<{ message?: string }>;
      if (ae.response) {
        const status = ae.response.status;
        const msg = ae.response.data?.message ?? ae.response.statusText;

        if (status === 429 && attempt < 3) {
          const wait = (attempt + 1) * 5000;
          logger.warn(`Rate limited — waiting ${wait / 1000}s before retry`);
          await new Promise(r => setTimeout(r, wait));
          return this.req<T>(method, path, body, auth, attempt + 1);
        }

        const detail = JSON.stringify(ae.response.data);
        throw new Error(`HTTP ${status}: ${msg} — ${detail}  [${method.toUpperCase()} ${path}]`);
      }
      throw err;
    }
  }

  // ── Auth ──────────────────────────────────────────────────────────────────

  async getAuthMessage(): Promise<string> {
    const r = await this.req<{ success: boolean; data: { message: string } }>('get', '/v1/auth/message');
    return r.data.message;
  }

  async authenticate(signer: string, message: string, signature: string): Promise<string> {
    const r = await this.req<{ success: boolean; data: { token: string } }>(
      'post', '/v1/auth', { signer, message, signature },
    );
    return r.data.token;
  }

  // ── Markets ───────────────────────────────────────────────────────────────

  async getMarketsPage(first = 100, after?: string): Promise<{ data: Market[]; cursor?: string }> {
    // status=OPEN filters to tradingStatus=OPEN — only currently active markets
    const qs = new URLSearchParams({ first: String(first), status: 'OPEN' });
    if (after) qs.set('after', after);
    const r = await this.req<{ success: boolean; data: Market[]; cursor?: string }>(
      'get', `/v1/markets?${qs}`,
    );
    // Normalize id to string (API returns numeric ids)
    const data = (r.data ?? []).map(m => ({ ...m, id: String(m.id) }));
    return { data, cursor: r.cursor };
  }

  async getAllMarkets(): Promise<Market[]> {
    const all: Market[] = [];
    let cursor: string | undefined;
    for (;;) {
      const { data, cursor: next } = await this.getMarketsPage(100, cursor);
      all.push(...data);
      if (!next || data.length === 0) break;
      cursor = next;
    }
    return all;
  }

  async getMarketStats(marketId: string): Promise<MarketStats> {
    const r = await this.req<{ success: boolean; data: MarketStats }>(
      'get', `/v1/markets/${marketId}/stats`,
    );
    return r.data;
  }

  async getOrderbook(marketId: string | number): Promise<Orderbook> {
    // Response: { success, data: { marketId, bids, asks, ... } }
    const r = await this.req<{
      success: boolean;
      data: { marketId: number; updateTimestampMs?: number; bids: [number, number][]; asks: [number, number][] };
    }>('get', `/v1/markets/${marketId}/orderbook`);
    const d = r.data;
    return {
      marketId: String(d.marketId),
      updateTimestampMs: d.updateTimestampMs,
      bids: d.bids ?? [],
      asks: d.asks ?? [],
    };
  }

  // ── Orders ────────────────────────────────────────────────────────────────

  async getOpenOrders(): Promise<OpenOrder[]> {
    const all: OpenOrder[] = [];
    let cursor: string | undefined;
    for (;;) {
      const qs = cursor ? `?after=${cursor}` : '';
      const r = await this.req<{ success: boolean; data: OpenOrder[]; cursor?: string }>(
        'get', `/v1/orders${qs}`, undefined, true,
      );
      // Normalize marketId to string (API returns numeric ids) — must match market.id in activeIds
      all.push(...(r.data ?? []).map(o => ({ ...o, marketId: String(o.marketId) })));
      if (!r.cursor || !r.data?.length) break;
      cursor = r.cursor;
    }
    return all;
  }

  async placeOrder(payload: unknown): Promise<{ orderHash: string }> {
    const r = await this.req<{ success: boolean; data: { code: string; orderHash: string } }>(
      'post', '/v1/orders', payload, true,
    );
    return r.data;
  }

  async removeOrders(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.req('post', '/v1/orders/remove', { data: { ids } }, true);
  }

  // ── Positions ─────────────────────────────────────────────────────────────

  async getPositions(): Promise<{ marketId: string; tokenId: string; size: string }[]> {
    const all: { marketId: string; tokenId: string; size: string }[] = [];
    let cursor: string | undefined;
    for (;;) {
      const qs = new URLSearchParams({ first: '100' });
      if (cursor) qs.set('after', cursor);
      const r = await this.req<{
        success: boolean;
        data: { marketId: string; tokenId: string; size: string }[];
        cursor?: string;
      }>('get', `/v1/positions?${qs}`, undefined, true);
      all.push(...(r.data ?? []));
      if (!r.cursor || !r.data?.length) break;
      cursor = r.cursor;
    }
    return all;
  }
}

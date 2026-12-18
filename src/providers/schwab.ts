/**
 * Schwab market-data provider.
 *
 * Schwab's individual developer API uses a standard OAuth2 authorization-code
 * flow with a short-lived (30 min) access token and a longer-lived (7 day)
 * refresh token. See docs/SETUP.md for how to register an app and get an App Key
 * / App Secret.
 *
 * This talks directly to the REST API with `fetch` rather than pulling in a
 * third-party Schwab client, so the OAuth/token handling here is fully
 * visible and auditable. Endpoints and parameter names follow Schwab's
 * published `marketdata` API (a continuation of the old TD Ameritrade API
 * shape); double-check against https://developer.schwab.com if Schwab has
 * changed anything since.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import open from "open";
import type { PriceBar } from "../models.js";
import { parseMarketHours, type MarketHours } from "../marketHours.js";
import { clearAuthExpired, markAuthExpired } from "./authState.js";
import { RateLimiter } from "./rateLimiter.js";
import type { PriceDataProvider } from "./types.js";

const AUTHORIZE_URL = "https://api.schwabapi.com/v1/oauth/authorize";
const TOKEN_URL = "https://api.schwabapi.com/v1/oauth/token";
const PRICE_HISTORY_URL = "https://api.schwabapi.com/marketdata/v1/pricehistory";
const QUOTES_URL = "https://api.schwabapi.com/marketdata/v1/quotes";
const INSTRUMENTS_URL = "https://api.schwabapi.com/marketdata/v1/instruments";
const MARKETS_URL = "https://api.schwabapi.com/marketdata/v1/markets";

// Refresh a bit before the access token actually expires to avoid racing a
// request against expiry.
const ACCESS_TOKEN_SAFETY_MARGIN_SECONDS = 60;

/**
 * `expired` distinguishes the weekly, expected wall - the 7-day refresh token
 * ran out and only a browser login fixes it - from a transient token-endpoint
 * failure. Callers use it to choose an exit code, and the scheduled script uses
 * that to keep going and publish the news rather than aborting the run.
 */
export class SchwabAuthError extends Error {
  readonly expired: boolean;

  constructor(message: string, options: { expired?: boolean } = {}) {
    super(message);
    this.expired = options.expired ?? false;
  }
}

/**
 * Whether a token-endpoint refusal means "log in again" rather than "try later".
 *
 * Matched against the whole body rather than a parsed field on purpose. Schwab
 * wraps the real answer in an outer envelope whose own `error` is misleading:
 * a dead refresh token comes back as
 *   {"error":"unsupported_token_type","error_description":"400 Bad Request: \"{
 *     \"error_description\":\"Refresh token is invalid, expired or revoked\",
 *     \"error\":\"invalid_grant\"}\""}
 * so reading `error` at the top level says `unsupported_token_type`, and the
 * fact we want is a JSON string inside a JSON string.
 */
export function isExpiredRefreshToken(status: number, body: string): boolean {
  if (status !== 400 && status !== 401) {
    return false;
  }
  return /invalid_grant|expired or revoked/i.test(body);
}

interface TokenState {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number; // unix epoch seconds
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

function tokenStateFromResponse(payload: TokenResponse, obtainedAt: number): TokenState {
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    accessTokenExpiresAt: obtainedAt + payload.expires_in,
  };
}

export class SchwabAuth {
  private appKey: string;
  private appSecret: string;
  private tokenPath: string;
  private callbackUrl: string;
  private state: TokenState | null;

  constructor(appKey: string, appSecret: string, tokenPath: string, callbackUrl = "https://127.0.0.1") {
    this.appKey = appKey;
    this.appSecret = appSecret;
    this.tokenPath = tokenPath;
    this.callbackUrl = callbackUrl;
    this.state = this.loadTokenState();
  }

  private loadTokenState(): TokenState | null {
    if (!existsSync(this.tokenPath)) {
      return null;
    }
    return JSON.parse(readFileSync(this.tokenPath, "utf-8")) as TokenState;
  }

  /**
   * Adopts whatever the token file holds now. The file, not this object, is the
   * truth: the order watcher keeps one SchwabAuth for weeks, and a
   * `schwab-login` (or another process's refresh) rewrites the file under it.
   * Without this the watcher renewed with the refresh token the last login had
   * replaced, was refused, and marked a healthy login expired (2026-12-17).
   * A missing or half-written file keeps what is in memory.
   */
  private reloadTokenState(): void {
    try {
      const fresh = this.loadTokenState();
      if (fresh) {
        this.state = fresh;
      }
    } catch {
      /* another process is mid-write; the next call reads it */
    }
  }

  private accessTokenDue(): boolean {
    return this.state !== null && Date.now() / 1000 >= this.state.accessTokenExpiresAt - ACCESS_TOKEN_SAFETY_MARGIN_SECONDS;
  }

  private saveTokenState(): void {
    if (!this.state) {
      return;
    }
    mkdirSync(dirname(this.tokenPath), { recursive: true });
    writeFileSync(this.tokenPath, JSON.stringify(this.state, null, 2));
    // Token file contains bearer credentials; keep it user-readable only.
    chmodSync(this.tokenPath, 0o600);
  }

  private basicAuthHeader(): string {
    return "Basic " + Buffer.from(`${this.appKey}:${this.appSecret}`).toString("base64");
  }

  /**
   * Run the one-time browser login flow and persist the resulting tokens.
   *
   * Only needs to be run once per refresh-token lifetime (Schwab refresh
   * tokens are valid for 7 days; re-run this whenever getAccessToken() starts
   * throwing SchwabAuthError because the refresh token expired).
   */
  async authorizeInteractive(): Promise<void> {
    const authUrl = `${AUTHORIZE_URL}?client_id=${this.appKey}&redirect_uri=${this.callbackUrl}`;
    console.log("Opening Schwab login in your browser. If it doesn't open, visit:");
    console.log(authUrl);
    await open(authUrl);

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const redirectedUrl = (
      await rl.question("\nAfter approving access, paste the full URL you were redirected to: ")
    ).trim();
    rl.close();

    const code = new URL(redirectedUrl).searchParams.get("code");
    if (!code) {
      throw new SchwabAuthError("Could not find an authorization `code` in the pasted URL.");
    }

    const obtainedAt = Date.now() / 1000;
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: this.basicAuthHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.callbackUrl,
      }),
    });
    if (!response.ok) {
      throw new SchwabAuthError(`Token exchange failed (${response.status}): ${await response.text()}`);
    }

    this.state = tokenStateFromResponse((await response.json()) as TokenResponse, obtainedAt);
    this.saveTokenState();
    clearAuthExpired(this.tokenPath);
  }

  private async refresh(): Promise<void> {
    if (!this.state) {
      // Same remedy as an expired refresh token, so it reports the same way.
      throw new SchwabAuthError(
        "No cached Schwab tokens found. Run `equity-watch schwab-login` first.",
        { expired: true }
      );
    }

    const obtainedAt = Date.now() / 1000;
    const used = this.state.refreshToken;
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: this.basicAuthHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: used,
      }),
    });
    if (!response.ok) {
      const body = await response.text();
      const expired = isExpiredRefreshToken(response.status, body);
      if (expired) {
        // A login may have landed between reading the file and this refusal.
        // Only the refresh token the file holds now can say the login expired.
        this.reloadTokenState();
        if (this.state.refreshToken !== used) {
          if (this.accessTokenDue()) {
            await this.refresh();
          }
          return;
        }
        // Leave a marker for the rest of the run: the dashboard publish is a
        // separate process and would otherwise have no way to say why the
        // check stopped producing news (src/providers/authState.ts).
        markAuthExpired(this.tokenPath, new Date().toISOString());
      }
      throw new SchwabAuthError(
        `Token refresh failed (${response.status}): ${body}. ` +
          "The refresh token may have expired (7 day lifetime) - re-run `equity-watch schwab-login`.",
        { expired }
      );
    }

    this.state = tokenStateFromResponse((await response.json()) as TokenResponse, obtainedAt);
    this.saveTokenState();
    clearAuthExpired(this.tokenPath);
  }

  async getAccessToken(): Promise<string> {
    this.reloadTokenState();
    if (!this.state) {
      throw new SchwabAuthError(
        "No cached Schwab tokens found. Run `equity-watch schwab-login` first.",
        { expired: true }
      );
    }
    if (this.accessTokenDue()) {
      await this.refresh();
    }
    return this.state.accessToken;
  }
}

interface Candle {
  datetime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface PriceHistoryResponse {
  candles: Candle[];
}

interface QuoteResponse {
  [symbol: string]: {
    quote?: {
      lastPrice: number;
      totalVolume: number;
      highPrice?: number;
      lowPrice?: number;
      bidPrice?: number;
      askPrice?: number;
      lastSize?: number;
      lastMICId?: string;
      tradeTime?: number;
    };
    regular?: { regularMarketLastPrice?: number };
    /** `exchangeName` is the primary listing ("Nasdaq", "NYSE", "NYSE Arca"). */
    reference?: { exchange?: string; exchangeName?: string };
  };
}

interface InstrumentsResponse {
  instruments?: { symbol?: string; fundamental?: { symbol?: string; beta?: number } }[];
}

/** Letters and digits only, so BRK.B, BRK/B and BRK-B compare equal. */
const symbolKey = (symbol: string): string => symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");

export interface Quote {
  lastPrice: number;
  /** Cumulative shares traded so far in the current session. */
  totalVolume: number;
  /**
   * The day's high and low. Only used to skip fetching minute bars for a
   * symbol whose range reaches none of its alerts; absent means "fetch".
   */
  dayHigh?: number;
  dayLow?: number;
  /**
   * What stood behind `lastPrice`, kept only so an extended-hours fire or a
   * crossing the bars didn't confirm can be explained afterwards. Nothing
   * decides on these.
   */
  bid?: number;
  ask?: number;
  lastSize?: number;
  /** The venue of the last trade, as a MIC (`XADF` is FINRA's off-exchange facility). */
  lastVenue?: string;
  /** When the last trade printed, epoch ms. */
  tradeTime?: number;
  /**
   * The last trade of the regular session (Schwab's `regularMarketLastPrice`).
   * Outside the session it is the close, a real price where `lastPrice` is a
   * hint. `alert revisit rules` judges on it.
   */
  regularPrice?: number;
  /**
   * The primary listing as Schwab names it ("Nasdaq", "NYSE", "NYSE Arca").
   * Current where the FMP profile cache is not: it is what keeps chart links
   * pointing at a symbol that changed exchange (src/profiles/listings.ts).
   */
  listing?: string;
}

function candlesToBars(candles: Candle[]): PriceBar[] {
  return candles.map((candle) => ({
    date: new Date(candle.datetime),
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
    volume: candle.volume,
  }));
}

// Schwab's Market Data API is limited to 120 calls/minute per app.
export const DEFAULT_MAX_REQUESTS_PER_MINUTE = 120;

/**
 * Schwab rejects a quotes request naming more than 500 symbols
 * ("Search combination should not exceed 500"). Larger asks are split and
 * merged, so callers can hand over the whole watchlist without caring.
 */
export const MAX_QUOTE_SYMBOLS_PER_REQUEST = 500;

export class SchwabProvider implements PriceDataProvider {
  private rateLimiter: RateLimiter;

  constructor(
    private auth: SchwabAuth,
    maxRequestsPerMinute: number = DEFAULT_MAX_REQUESTS_PER_MINUTE
  ) {
    this.rateLimiter = new RateLimiter(maxRequestsPerMinute, 60_000);
  }

  async getDailyBars(symbol: string, start: Date, end: Date): Promise<PriceBar[]> {
    const params = new URLSearchParams({
      symbol,
      periodType: "year",
      frequencyType: "daily",
      frequency: "1",
      startDate: String(start.getTime()),
      endDate: String(end.getTime()),
      needExtendedHoursData: "false",
    });

    await this.rateLimiter.acquire();
    const accessToken = await this.auth.getAccessToken();
    const response = await fetch(`${PRICE_HISTORY_URL}?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(
        `Schwab price history request for ${symbol} failed (${response.status}): ${await response.text()}`
      );
    }

    const payload = (await response.json()) as PriceHistoryResponse;
    return candlesToBars(payload.candles ?? []);
  }

  /**
   * Minute-granularity bars covering the last `daysBack` trading sessions
   * (Schwab's finest available resolution via REST; there's no sub-minute
   * history short of the separate streaming API). Used for "volume in the
   * last N seconds/minutes/hours" alerts - callers filter the result down
   * to the actual window they care about.
   */
  async getIntradayBars(symbol: string, daysBack: number): Promise<PriceBar[]> {
    const params = new URLSearchParams({
      symbol,
      periodType: "day",
      period: String(daysBack),
      frequencyType: "minute",
      frequency: "1",
      needExtendedHoursData: "false",
    });

    await this.rateLimiter.acquire();
    const accessToken = await this.auth.getAccessToken();
    const response = await fetch(`${PRICE_HISTORY_URL}?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(
        `Schwab intraday price history request for ${symbol} failed (${response.status}): ${await response.text()}`
      );
    }

    const payload = (await response.json()) as PriceHistoryResponse;
    return candlesToBars(payload.candles ?? []);
  }

  /**
   * Minute bars between two instants, extended hours included. Only used to
   * confirm a pre- or post-market crossing against what actually traded; the
   * regular-session `getIntradayBars` stays regular-only because volume
   * baselines and moving averages are measured on regular hours.
   */
  async getExtendedBars(symbol: string, start: Date, end: Date): Promise<PriceBar[]> {
    const params = new URLSearchParams({
      symbol,
      periodType: "day",
      frequencyType: "minute",
      frequency: "1",
      startDate: String(start.getTime()),
      endDate: String(end.getTime()),
      needExtendedHoursData: "true",
    });

    await this.rateLimiter.acquire();
    const accessToken = await this.auth.getAccessToken();
    const response = await fetch(`${PRICE_HISTORY_URL}?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(
        `Schwab extended-hours price history request for ${symbol} failed (${response.status}): ${await response.text()}`
      );
    }

    const payload = (await response.json()) as PriceHistoryResponse;
    return candlesToBars(payload.candles ?? []);
  }

  /** Current last-traded price and cumulative session volume per symbol. */
  async getQuotes(symbols: string[]): Promise<Map<string, Quote>> {
    if (symbols.length === 0) {
      return new Map();
    }
    if (symbols.length > MAX_QUOTE_SYMBOLS_PER_REQUEST) {
      const merged = new Map<string, Quote>();
      for (let i = 0; i < symbols.length; i += MAX_QUOTE_SYMBOLS_PER_REQUEST) {
        const chunk = await this.getQuotes(symbols.slice(i, i + MAX_QUOTE_SYMBOLS_PER_REQUEST));
        for (const [symbol, quote] of chunk) {
          merged.set(symbol, quote);
        }
      }
      return merged;
    }

    await this.rateLimiter.acquire();
    const accessToken = await this.auth.getAccessToken();
    const params = new URLSearchParams({ symbols: symbols.join(",") });
    const response = await fetch(`${QUOTES_URL}?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(`Schwab quotes request failed (${response.status}): ${await response.text()}`);
    }

    const payload = (await response.json()) as QuoteResponse;
    const result = new Map<string, Quote>();
    for (const [symbol, data] of Object.entries(payload)) {
      if (data.quote?.lastPrice !== undefined) {
        const { highPrice, lowPrice, bidPrice, askPrice, lastSize, lastMICId, tradeTime } = data.quote;
        result.set(symbol, {
          lastPrice: data.quote.lastPrice,
          totalVolume: data.quote.totalVolume ?? 0,
          ...(highPrice !== undefined && lowPrice !== undefined ? { dayHigh: highPrice, dayLow: lowPrice } : {}),
          ...(bidPrice !== undefined ? { bid: bidPrice } : {}),
          ...(askPrice !== undefined ? { ask: askPrice } : {}),
          ...(lastSize !== undefined ? { lastSize } : {}),
          ...(lastMICId !== undefined ? { lastVenue: lastMICId } : {}),
          ...(tradeTime !== undefined ? { tradeTime } : {}),
          ...(data.regular?.regularMarketLastPrice !== undefined ? { regularPrice: data.regular.regularMarketLastPrice } : {}),
          ...(data.reference?.exchangeName ? { listing: data.reference.exchangeName } : {}),
        });
      }
    }
    return result;
  }

  /**
   * A symbol's beta (5-year monthly, vs. the market - Schwab computes this
   * for us, no need to correlate against a benchmark ourselves). Returns
   * null if the instrument has no fundamental data rather than throwing,
   * since a missing beta just means "don't scale" to callers.
   */
  async getBeta(symbol: string): Promise<number | null> {
    return (await this.lookupBeta(symbol)).beta;
  }

  /**
   * Like `getBeta`, but a response that says nothing about the symbol's beta
   * (401, 403, 429, 5xx) throws instead of reading as "no beta". For callers
   * that write the answer down: a transient error recorded as null would be
   * indistinguishable from an ETF that simply has none. Other non-OK statuses
   * (404 and the like) still mean the instrument has no data, so they stay null.
   */
  async getBetaStrict(symbol: string): Promise<number | null> {
    const { beta, status } = await this.lookupBeta(symbol);
    if (status === 401 || status === 403 || status === 429 || status >= 500) {
      throw new Error(`Schwab beta request for ${symbol} failed (${status})`);
    }
    return beta;
  }

  private async lookupBeta(symbol: string): Promise<{ beta: number | null; status: number }> {
    await this.rateLimiter.acquire();
    const accessToken = await this.auth.getAccessToken();
    const params = new URLSearchParams({ symbol, projection: "fundamental" });
    const response = await fetch(`${INSTRUMENTS_URL}?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      return { beta: null, status: response.status };
    }
    const payload = (await response.json()) as InstrumentsResponse;
    // Only an instrument that says it is this symbol counts. Taking [0] blindly
    // would file another stock's beta under this key if Schwab ever answered a
    // lookup with something else first. One that names no symbol can't be told
    // apart, so it is accepted rather than discarded.
    const wanted = symbolKey(symbol);
    const instrument = payload.instruments?.find((candidate) => {
      const named = candidate.symbol ?? candidate.fundamental?.symbol;
      return named === undefined || symbolKey(named) === wanted;
    });
    const beta = instrument?.fundamental?.beta;
    return { beta: typeof beta === "number" && Number.isFinite(beta) ? beta : null, status: response.status };
  }

  /**
   * Equity market hours for a date, including pre/post-market windows and
   * the shortened sessions on half days. `date` is YYYY-MM-DD in US/Eastern.
   */
  async getMarketHours(date: string): Promise<MarketHours> {
    await this.rateLimiter.acquire();
    const accessToken = await this.auth.getAccessToken();
    const params = new URLSearchParams({ markets: "equity", date });
    const response = await fetch(`${MARKETS_URL}?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(`Schwab market-hours request failed (${response.status}): ${await response.text()}`);
    }
    return parseMarketHours(await response.json(), date);
  }
}

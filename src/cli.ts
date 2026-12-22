#!/usr/bin/env node
import "./env.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { loadEnvFile } from "./env.js";
import { stringify } from "csv-stringify/sync";
import { analyzeAlert, AnalysisParams } from "./analysis.js";
import { revisitsToBreakoutAlerts } from "./alerts/bridge.js";
import { applyRelevelPatch, relevelEntry, suggestLevel, type RelevelPatch } from "./alerts/relevel.js";
import { buildSeedPlan, closeOnOrAfter, resolveLevel, seedDirection } from "./alerts/seed.js";
import {
  addAlert,
  checkAlerts,
  editAlert,
  type BaselineResolver,
  type FollowUpEvent,
  type MarketData,
  type WatchOrigin,
} from "./alerts/engine.js";
import { baselineKey, computeBaseline } from "./alerts/volumeBaseline.js";
import {
  DEFAULT_ALERT_DIRECTION,
  effectiveTrigger,
  type Alert as WatchAlert,
} from "./alerts/models.js";
import { endedOnFiredSide, entryDirection, reversalOf, reversionWindowFor, sideOf } from "./alerts/reversion.js";
import { currentAtrs, loadAtrStore, refreshAtrs, saveAtrStore, type AtrStore } from "./alerts/symbolAtr.js";
import { followLevels } from "./alerts/follow.js";
import { appendAutoChanges, loadAutoChanges, newAutoChange, recentAutoChanges } from "./alerts/autoLog.js";
import { applyQueueRules, compareRanked, dismissWithSnooze, driftText, queueRank, queueSettings, snoozeText } from "./alerts/queueRules.js";
import { DEFAULT_TOUCH_MARGIN_PCT, describeMaAlert, type DailyHistoryResolver } from "./alerts/maEngine.js";
import { describeAlertCondition, describeVolumeCondition } from "./alerts/describe.js";
import { liveAlertsFor, normalizeSymbolQuery, renderSymbolAlerts } from "./alerts/symbolView.js";
import { ConsoleNotifier } from "./alerts/notify.js";
import { writeAlertTriggerReport } from "./alerts/report.js";
import { explainPriority, type RevisitEntry } from "./alerts/revisit.js";
import {
  applyRevisitLevel,
  closeRevisitsForSymbol,
  editClosure,
  listRevisits,
  loadRevisits,
  migrateDirectionStores,
  saveRevisits,
} from "./alerts/revisitStore.js";
import { listAlerts, loadAlerts, removeAlert, saveAlerts } from "./alerts/store.js";
import { queueStopOuts, stopOutEntries } from "./alerts/stopOuts.js";
import { addLot, addStop, checkHoldings, fillStopAtrs } from "./holdings/engine.js";
import { fillFireAtrs } from "./alerts/fireAtr.js";
import { coverCandidates, coverLevel } from "./holdings/cover.js";
import { applyPendingPurchases, describePendingOutcome, purchaseAutoChanges, purchaseClosure, purchaseLevel, purchaseTarget } from "./holdings/purchaseAlert.js";
import { computeBasis, heldSymbolsOf, type HoldingsStore, type Sale } from "./holdings/models.js";
import { ConsoleHoldingsNotifier } from "./holdings/notify.js";
import { writeHoldingsAlertReport } from "./holdings/report.js";
import {
  mergeImportPlans,
  parseWebullHoldings,
  type HoldingsImportPlan,
} from "./holdings/import.js";
import { loadHoldingsStore, removeStop, saveHoldingsStore } from "./holdings/store.js";
import {
  applySyncPlan,
  describeCashStatus,
  describeChange,
  parseAccountMap,
  parseLowCash,
  planWebullSync,
  renderSyncPlan,
  syncClosures,
  type WebullAccountSnapshot,
} from "./holdings/webullSync.js";
import { ordersConfig, DEFAULT_ORDERS_STATE_FILE } from "./orders/config.js";
import { renderUnicodeCompact } from "uqr";
import { newTotpSecret, otpauthUri } from "./orders/totp.js";
import { DEFAULT_ORDERS_LOG, s3Uploader, watchOrders, type WatchContext } from "./orders/watch.js";
import { DEFAULT_ORDER_CACHE_DIR, loadOrderCache, mergeOrders, nextReadStart, orderCachePath, saveOrderCache, type OrderCache } from "./holdings/webullOrders.js";
import { buildDashboard, renderDashboard, type HoldingDailyStats } from "./dashboard.js";
import { errorText } from "./errorText.js";
import { normalizeSymbols, parseSymbolsFile, runBeta } from "./beta.js";
import { localDateString, MARKET_TIME_ZONE, pad2, zonedTimeToUtc } from "./timezone.js";
import { averageTrueRange } from "./indicators/atr.js";
import { round } from "./round.js";
import { isEntryPoint } from "./entrypoint.js";
import { publishSite } from "./web/publish.js";
import { buildAlertRows } from "./web/alertsPage.js";
import { applyOp, DEFAULT_OP_LOG, loadOpLog, parseOp, recentOpResults, type ApplyContext } from "./ops/apply.js";
import { pullOps, sqsOpsQueue } from "./ops/pull.js";
import { drainIntervalMinutes, recordDrain, type OpsPullState } from "./ops/schedule.js";
import { parseAddInput, parseAlertEdit, parseRevisitDismiss } from "./ops/validate.js";
import { sealVault, vaultContents } from "./web/vault.js";
import { shouldPublish, siteDocument, siteFingerprint, writeSite, type OpsPublishState, type PublishState } from "./web/site.js";
import {
  EXTENDED_SESSIONS,
  REGULAR_SESSIONS,
  describeSession,
  isPollable,
  marketDate,
  msUntilNextSession,
  reviveMarketHours,
  sessionAt,
  type MarketHours,
  type Session,
} from "./marketHours.js";
import { updateHistory } from "./history.js";
import type { Alert, BreakoutVerdict, PriceBar } from "./models.js";
import { parseAlerts } from "./parse.js";
import { CachingProvider } from "./providers/cache.js";
import { FMP_FREE_DAILY_LIMIT, FmpProvider } from "./providers/fmp.js";
import { DEFAULT_MAX_REQUESTS_PER_MINUTE, SchwabAuth, SchwabAuthError, SchwabProvider, type Quote } from "./providers/schwab.js";
import { EXIT_SCHWAB_LOGIN_EXPIRED, readAuthState } from "./providers/authState.js";
import type { PriceDataProvider } from "./providers/types.js";
import { WEBULL_HISTORY_START, WebullAuthError, WebullClient, WebullError, type WebullEnvironment } from "./providers/webull.js";
import { DailyBudget } from "./profiles/budget.js";
import { companyInfoFromProfiles, loadCachedProfile, listCachedProfiles, profileNeedsFetch, saveCachedProfile } from "./profiles/store.js";
import { knownExchanges, recordListings } from "./profiles/listings.js";
import { checkSpreadStops } from "./spreads/spreadCheck.js";
import {
  bookOf,
  describeSpreadFire,
  fireAtLevel,
  loadSpreadStops,
  readSpreadFile,
  saveSpreadStops,
  spreadLabel,
  syncedFromOf,
  syncSpreadStops,
  type SpreadBook,
} from "./spreads/spreadStops.js";
import { gatherKnownSymbols } from "./profiles/universe.js";
import { cashEquivalentSymbols, ignoredSymbols, isIgnored, loadTuningConfig, resolveParamsForSymbol, type TuningConfig } from "./tuning.js";

const VERDICT_ORDER: Record<string, number> = {
  CONFIRMED_BREAKOUT: 0,
  WATCH: 1,
  WATCH_WEAK: 2,
  NO_CLOSE_CONFIRM: 3,
  NO: 4,
  INSUFFICIENT_DATA: 5,
  SKIPPED: 6,
  PROVIDER_ERROR: 7,
};

const OUTPUT_FIELDS = [
  "verdict",
  "symbol",
  "exchange",
  "alert_time",
  "level",
  "close_on_alert_day",
  "pct_above_level",
  "volume_on_alert_day",
  "avg_volume_baseline",
  "volume_ratio",
  "volume_trend_ratio",
  "near_recent_high",
  "held_above_level",
  "days_held",
  "notes",
  "alert_id",
];

function tradingToCalendarDays(tradingDays: number): number {
  return Math.trunc(tradingDays * 1.6) + 10;
}

function calendarRangeForSymbol(alerts: Alert[], params: AnalysisParams): { start: Date; end: Date } {
  const alertDates = alerts.map((a) => a.time.getTime());
  const lookbackDays = Math.max(params.baselineDays, params.recentHighLookbackDays);
  const dayMs = 24 * 60 * 60 * 1000;
  const start = new Date(Math.min(...alertDates) - tradingToCalendarDays(lookbackDays) * dayMs);
  let end = new Date(Math.max(...alertDates) + tradingToCalendarDays(params.holdDays) * dayMs);
  const today = new Date();
  if (end > today) {
    end = today;
  }
  return { start, end };
}

function providerErrorVerdict(alert: Alert, err: unknown): BreakoutVerdict {
  return {
    alert,
    closeOnAlertDay: null,
    pctAboveLevel: null,
    volumeOnAlertDay: null,
    avgVolumeBaseline: null,
    volumeRatio: null,
    volumeTrendRatio: null,
    nearRecentHigh: null,
    heldAboveLevel: null,
    daysHeld: 0,
    verdict: "PROVIDER_ERROR",
    notes: String(err instanceof Error ? err.message : err),
  };
}

function fmt(value: number | null): string {
  return value === null ? "" : value.toFixed(4);
}

interface CommonOpts {
  appKey?: string;
  appSecret?: string;
  tokenPath: string;
}

function resolveMaxRequestsPerMinute(): number {
  const raw = process.env.SCHWAB_MAX_REQUESTS_PER_MINUTE;
  const parsed = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_REQUESTS_PER_MINUTE;
}

const MISSING_SCHWAB_CREDENTIALS =
  "Missing Schwab credentials. Set SCHWAB_APP_KEY / SCHWAB_APP_SECRET in a .env file (or env vars) " +
  "or pass --app-key/--app-secret. See docs/SETUP.md.";

/**
 * Schwab app credentials from flags or the environment, or null when either is
 * unset. Null rather than an exit, because not every caller should die of it:
 * `schwabLoginBlocker` treats no-Schwab-at-all as "nothing to check", and the
 * market-hours cache throws so `alert check` can carry on without a session.
 */
function schwabCredentials(opts: CommonOpts): { appKey: string; appSecret: string } | null {
  const appKey = opts.appKey ?? process.env.SCHWAB_APP_KEY;
  const appSecret = opts.appSecret ?? process.env.SCHWAB_APP_SECRET;
  return appKey && appSecret ? { appKey, appSecret } : null;
}

/** The authenticator, or exit 1 with the one message. */
function schwabAuth(opts: CommonOpts): SchwabAuth {
  const creds = schwabCredentials(opts);
  if (creds === null) {
    console.error(MISSING_SCHWAB_CREDENTIALS);
    process.exit(1);
  }
  return new SchwabAuth(creds.appKey, creds.appSecret, opts.tokenPath);
}

function schwabProvider(opts: CommonOpts): SchwabProvider {
  return new SchwabProvider(schwabAuth(opts), resolveMaxRequestsPerMinute());
}

function buildSchwabProvider(opts: CommonOpts & { noCache?: boolean; cacheDir: string }): PriceDataProvider {
  const provider = schwabProvider(opts);
  if (opts.noCache) {
    return provider;
  }
  return new CachingProvider(provider, opts.cacheDir);
}

const BETA_CACHE_DIR = join(".cache", "beta");

function buildBetaFetcher(opts: CommonOpts & { noCache?: boolean }): (symbol: string) => Promise<number | null> {
  const provider = schwabProvider(opts);

  return async (symbol: string) => {
    if (opts.noCache) {
      return provider.getBeta(symbol);
    }
    const file = join(BETA_CACHE_DIR, `${symbol.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
    if (existsSync(file)) {
      return (JSON.parse(readFileSync(file, "utf-8")) as { beta: number | null }).beta;
    }
    const beta = await provider.getBeta(symbol);
    mkdirSync(BETA_CACHE_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify({ beta }));
    return beta;
  };
}

/**
 * Betas for the held symbols, for the holdings rows. Read before either build
 * so the quote-less fingerprint build and the real one carry the same values.
 * A symbol not yet cached is fetched once (the cache never expires); with no
 * Schwab configured, or the login expired, it is left out and reads as
 * unknown rather than failing the publish.
 */
async function heldBetas(opts: CommonOpts, symbols: string[]): Promise<Map<string, number | null>> {
  const betas = new Map<string, number | null>();
  let fetcher: ((symbol: string) => Promise<number | null>) | null = null;
  for (const symbol of symbols) {
    const file = join(BETA_CACHE_DIR, `${symbol.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
    if (existsSync(file)) {
      betas.set(symbol, (JSON.parse(readFileSync(file, "utf-8")) as { beta: number | null }).beta);
      continue;
    }
    if (schwabCredentials(opts) === null) {
      continue;
    }
    try {
      betas.set(symbol, await (fetcher ??= buildBetaFetcher(opts))(symbol));
    } catch (err) {
      console.error(`  ! beta fetch failed (${errorText(err)}); holdings betas are incomplete this run.`);
      break;
    }
  }
  return betas;
}

/**
 * ATR(14) and the highest close since purchase for the held symbols, so the
 * holdings page can judge a stop the way a trailing stop is set: so many ATRs
 * under the high it has reached, never under a pullback. Read before either
 * build, like the betas, so the fingerprint build and the real one agree.
 *
 * The request ends at Eastern midnight today, which keys the bar cache by
 * trading date: the first run of a day fetches one request per held symbol,
 * every later run that day reads the cache. Today's forming bar is dropped even
 * if the response carries one, so both values are fixed for the day and move
 * the fingerprint once, not every run. Today's own move is the page's to add,
 * from the live price.
 *
 * `firstPurchase` is each symbol's earliest lot date: the high is taken from
 * then, and the fetch reaches back at least 60 days whatever it says, so
 * Wilder's smoothing has room to settle on a position bought last week.
 */
async function heldDailyStats(opts: CommonOpts, firstPurchase: Map<string, string>, now: Date): Promise<Map<string, HoldingDailyStats>> {
  const stats = new Map<string, HoldingDailyStats>();
  if (firstPurchase.size === 0 || schwabCredentials(opts) === null) {
    return stats;
  }
  const today = marketDate(now);
  const provider = new CachingProvider(schwabProvider(opts), join(".cache", "bars"));
  for (const [symbol, purchased] of firstPurchase) {
    try {
      const bars = await dailyBarsBefore(provider, symbol, today, purchased);
      const atr = averageTrueRange(bars);
      const held = bars.filter((b) => marketDate(b.date) >= purchased);
      stats.set(symbol, {
        atr: atr === null ? null : round(atr, 4),
        highClose: held.length === 0 ? null : Math.max(...held.map((b) => b.close)),
      });
    } catch (err) {
      console.error(`  ! ${symbol}: daily bars failed (${errorText(err)}); no ATR for it this run.`);
      // An expired login fails every symbol the same way.
      if (err instanceof SchwabAuthError) {
        break;
      }
    }
  }
  return stats;
}

function easternMidnight(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return zonedTimeToUtc(y, m, d, 0, 0, 0, MARKET_TIME_ZONE);
}

/**
 * Completed daily bars before the trading date `date`, from `from` and at least
 * 60 days back. Ending the request at Eastern midnight keys the bar cache by
 * trading date, and the filter drops that day's own bar if the response carries one.
 */
async function dailyBarsBefore(provider: PriceDataProvider, symbol: string, date: string, from: string = date): Promise<PriceBar[]> {
  const end = easternMidnight(date);
  const start = new Date(Math.min(easternMidnight(from).getTime(), end.getTime() - 60 * 86_400_000));
  return (await provider.getDailyBars(symbol, start, end)).filter((b) => marketDate(b.date) < date);
}

/**
 * ATR(14) on each stop sale that has none (`fillStopAtrs`), as of the close
 * before it sold. `holdings sync` records Webull's stop sales with no market
 * data, and runs whether or not Schwab is logged in, so this is best-effort:
 * without a login a sale stays null and the next run tries again. The request
 * for a past date never changes, so the bar cache makes the retry free once
 * one succeeds.
 */
async function fillStopSaleAtrs(opts: CommonOpts, store: HoldingsStore): Promise<Sale[]> {
  if (schwabCredentials(opts) === null) {
    return [];
  }
  const provider = new CachingProvider(schwabProvider(opts), join(".cache", "bars"));
  let loginFailed = false;
  return fillStopAtrs(store, async (symbol, date) => {
    if (loginFailed) return undefined;
    try {
      const atr = averageTrueRange(await dailyBarsBefore(provider, symbol, date));
      return atr === null ? null : round(atr, 4);
    } catch (err) {
      console.error(`  ! ${symbol}: daily bars failed (${errorText(err)}); its stop sale has no ATR yet.`);
      // An expired login fails every symbol the same way.
      loginFailed = err instanceof SchwabAuthError;
      return undefined;
    }
  });
}

/**
 * ATR(14) on fires that have none (`fillFireAtrs`), as of the close before
 * each fire's trading day. Best-effort like the stop sales: a failed fetch
 * leaves the fire for the next check, and an expired login stops the pass.
 * The request for a past date never changes, so the bar cache serves repeats.
 */
async function fillRevisitAtrs(opts: CommonOpts, entries: RevisitEntry[]): Promise<RevisitEntry[]> {
  if (schwabCredentials(opts) === null) {
    return [];
  }
  const provider = new CachingProvider(schwabProvider(opts), join(".cache", "bars"));
  let loginFailed = false;
  return fillFireAtrs(entries, async (symbol, date) => {
    if (loginFailed) return undefined;
    try {
      const atr = averageTrueRange(await dailyBarsBefore(provider, symbol, date));
      return atr === null ? null : round(atr, 4);
    } catch (err) {
      console.error(`  ! ${symbol}: daily bars failed (${errorText(err)}); its fire on ${date} has no ATR yet.`);
      loginFailed = err instanceof SchwabAuthError;
      return undefined;
    }
  });
}

/**
 * ATR(14) for every symbol with a live alert (src/alerts/symbolAtr.ts), a few
 * dozen stalest a run. Best-effort like the fires' ATRs: a failed fetch leaves
 * the symbol for the next run, and an expired login stops the pass. Fetched
 * uncached: the ATR file is the cache, and a bar file per symbol per day would
 * pile up seven hundred files a day in .cache/bars.
 */
async function refreshAlertAtrs(opts: CommonOpts, alerts: WatchAlert[], ignored: Set<string>, now: Date): Promise<AtrStore> {
  const store = loadAtrStore();
  if (schwabCredentials(opts) === null) {
    return store;
  }
  const symbols = new Set(alerts.filter((a) => a.status === "live" && !ignored.has(a.symbol.toUpperCase())).map((a) => a.symbol));
  const today = marketDate(now);
  const provider = schwabProvider(opts);
  let loginFailed = false;
  const set = await refreshAtrs(store, symbols, today, async (symbol) => {
    if (loginFailed) return undefined;
    try {
      const atr = averageTrueRange(await dailyBarsBefore(provider, symbol, today));
      return atr === null ? null : round(atr, 4);
    } catch (err) {
      console.error(`  ! ${symbol}: daily bars failed (${errorText(err)}); its ATR waits for a later run.`);
      loginFailed = err instanceof SchwabAuthError;
      return undefined;
    }
  });
  saveAtrStore(store);
  const due = [...symbols].filter((s) => store[s]?.asOf !== today).length;
  if (set.length > 0) {
    console.log(`Refreshed ATR for ${set.length} symbol(s)${due > 0 ? `; ${due} still due today` : ""}.`);
  }
  return store;
}

const VOLUME_BASELINE_CACHE_DIR = join(".cache", "volume-baseline");

/**
 * Typical-volume lookups, cached per symbol+window and keyed to the market
 * date. Checks run every few minutes; recomputing would mean a bar fetch per
 * volume alert per poll, while the answer only meaningfully changes once a
 * day. A cached zero is not stored - it usually means a failed fetch rather
 * than a symbol that genuinely doesn't trade.
 */
function buildBaselineResolver(market: MarketData, now: Date = new Date()): BaselineResolver {
  const today = marketDate(now);
  const memo = new Map<string, number | null>();

  return async (symbol, condition) => {
    const key = baselineKey(symbol, condition);
    if (memo.has(key)) {
      return memo.get(key)!;
    }
    const file = join(VOLUME_BASELINE_CACHE_DIR, `${key}.json`);
    if (existsSync(file)) {
      const cached = JSON.parse(readFileSync(file, "utf-8")) as { baseline: number; date: string };
      if (cached.date === today && cached.baseline > 0) {
        memo.set(key, cached.baseline);
        return cached.baseline;
      }
    }
    try {
      const baseline = await computeBaseline(symbol, condition, market, now);
      if (baseline > 0) {
        mkdirSync(VOLUME_BASELINE_CACHE_DIR, { recursive: true });
        writeFileSync(file, JSON.stringify({ baseline, date: today, computedAt: now.toISOString() }));
      }
      memo.set(key, baseline > 0 ? baseline : null);
      return memo.get(key)!;
    } catch (err) {
      console.error(`  ! ${symbol}: volume baseline unavailable (${errorText(err)})`);
      memo.set(key, null);
      return null;
    }
  };
}

const MA_DAILY_CACHE_DIR = join(".cache", "ma-daily");

/**
 * Daily history for 1D/1W moving averages, cached per symbol+lookback and
 * keyed to the market date. The averages only use completed bars, so what
 * they need changes once a day; refetching up to 15 years of dailies every
 * poll would be pure waste.
 */
function buildDailyHistoryResolver(market: MarketData, now: Date = new Date()): DailyHistoryResolver {
  const today = marketDate(now);
  return async (symbol, lookbackDays) => {
    const file = join(MA_DAILY_CACHE_DIR, `${symbol.replace(/[^A-Za-z0-9_-]/g, "_")}_${lookbackDays}.json`);
    if (existsSync(file)) {
      const cached = JSON.parse(readFileSync(file, "utf-8")) as {
        date: string;
        bars: (Omit<PriceBar, "date"> & { date: string })[];
      };
      if (cached.date === today) {
        return cached.bars.map((b) => ({ ...b, date: new Date(b.date) }));
      }
    }
    const bars = await market.getDailyBars(symbol, new Date(now.getTime() - lookbackDays * 86_400_000), now);
    if (bars.length > 0) {
      mkdirSync(MA_DAILY_CACHE_DIR, { recursive: true });
      writeFileSync(file, JSON.stringify({ date: today, bars: bars.map((b) => ({ ...b, date: b.date.toISOString() })) }));
    }
    return bars;
  };
}

const HOURS_CACHE_DIR = join(".cache", "hours");

/**
 * Market hours for a past or present date never change once published, so
 * they cache to disk permanently. This keeps a 15-minute poller from spending
 * a request per check just to ask whether the market is open.
 */
async function getMarketHoursCached(opts: CommonOpts, date: string): Promise<MarketHours> {
  const file = join(HOURS_CACHE_DIR, `${date}.json`);
  if (existsSync(file)) {
    const revived = reviveMarketHours(JSON.parse(readFileSync(file, "utf-8")));
    if (revived !== null) {
      return revived;
    }
  }
  if (schwabCredentials(opts) === null) {
    throw new Error(MISSING_SCHWAB_CREDENTIALS);
  }
  const hours = await schwabProvider(opts).getMarketHours(date);
  mkdirSync(HOURS_CACHE_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify(hours));
  return hours;
}

function buildMarketData(opts: CommonOpts): MarketData {
  const provider = schwabProvider(opts);
  return {
    getQuotes: (symbols) => provider.getQuotes(symbols),
    getIntradayBars: (symbol, daysBack) => provider.getIntradayBars(symbol, daysBack),
    getDailyBars: (symbol, start, end) => provider.getDailyBars(symbol, start, end),
    getExtendedBars: (symbol, start, end) => provider.getExtendedBars(symbol, start, end),
  };
}

/** Records each quote's listing as it passes, so chart prefixes follow a symbol that changes exchange. */
function recordingListings(market: MarketData, profileCacheDir: string): MarketData {
  return {
    ...market,
    getQuotes: async (symbols) => {
      const quotes = await market.getQuotes(symbols);
      recordListings(profileCacheDir, quotes);
      return quotes;
    },
  };
}

async function cmdSchwabLogin(opts: CommonOpts): Promise<void> {
  const auth = schwabAuth(opts);
  await auth.authorizeInteractive();
  console.log(`Saved Schwab tokens to ${opts.tokenPath}`);
}

interface BetaCmdOpts extends CommonOpts {
  symbolsFile?: string;
  out?: string;
}

/**
 * stdout carries the JSON and nothing else (the consumer may pipe it), so every
 * message here goes through stderr. Built on `getBetaStrict` and not
 * `buildBetaFetcher`: that one caches forever, which would serve a stale beta
 * for as long as the file exists. See docs/BETA.md.
 */
async function cmdBeta(symbols: string[], opts: BetaCmdOpts): Promise<void> {
  let requested = symbols;
  if (opts.symbolsFile !== undefined) {
    try {
      requested = [...symbols, ...parseSymbolsFile(readFileSync(opts.symbolsFile, "utf-8"))];
    } catch (err) {
      console.error(`Could not read ${opts.symbolsFile} (${errorText(err)}).`);
      process.exit(1);
    }
  }
  // Built on first use, so asking for no symbols gets the usage message and
  // not a complaint about credentials.
  let provider: SchwabProvider | null = null;
  const code = await runBeta(
    { symbols: normalizeSymbols(requested), out: opts.out },
    {
      getBeta: (symbol) => (provider ??= schwabProvider(opts)).getBetaStrict(symbol),
      now: () => new Date(),
      stdout: (text) => process.stdout.write(text),
      stderr: (line) => console.error(line),
    }
  );
  if (code !== 0) {
    process.exit(code);
  }
}

interface AnalyzeOpts extends CommonOpts {
  csv?: string;
  fromAlerts?: string | true;
  out?: string;
  symbol?: string[];
  noCache?: boolean;
  cacheDir: string;
  historyDir: string;
  config: string;
  baselineDays?: number;
  volumeRatioThreshold?: number;
  volumeTrendDays?: number;
  recentHighLookbackDays?: number;
  recentHighTolerance?: number;
  holdDays?: number;
}

/** CLI flags, if explicitly passed, override everything else for the whole run. */
function applyCliOverrides(params: AnalysisParams, opts: AnalyzeOpts): AnalysisParams {
  return {
    ...params,
    baselineDays: opts.baselineDays ?? params.baselineDays,
    volumeRatioThreshold: opts.volumeRatioThreshold ?? params.volumeRatioThreshold,
    volumeTrendDays: opts.volumeTrendDays ?? params.volumeTrendDays,
    recentHighLookbackDays: opts.recentHighLookbackDays ?? params.recentHighLookbackDays,
    recentHighTolerance: opts.recentHighTolerance ?? params.recentHighTolerance,
    holdDays: opts.holdDays ?? params.holdDays,
  };
}

export async function runAnalyze(
  opts: AnalyzeOpts,
  provider: PriceDataProvider,
  getBeta: (symbol: string) => Promise<number | null>
): Promise<BreakoutVerdict[]> {
  let alerts: Alert[] = opts.fromAlerts
    ? revisitsToBreakoutAlerts(listRevisits(opts.fromAlerts === true ? "revisits.json" : opts.fromAlerts, { status: "all" }))
    : parseAlerts(opts.csv!);
  if (opts.symbol && opts.symbol.length > 0) {
    const wanted = new Set(opts.symbol.map((s) => s.toUpperCase()));
    alerts = alerts.filter((a) => wanted.has(a.symbol.toUpperCase()));
  }
  if (alerts.length === 0) {
    throw new Error("No alerts matched (check --csv/--from-alerts path and --symbol filters).");
  }

  const rawConfig = loadTuningConfig(opts.config);
  const config: TuningConfig = rawConfig ?? {};
  const hasConfigFile = rawConfig !== null;

  const bySymbol = new Map<string, Alert[]>();
  for (const alert of alerts) {
    const list = bySymbol.get(alert.symbol) ?? [];
    list.push(alert);
    bySymbol.set(alert.symbol, list);
  }

  const verdicts: BreakoutVerdict[] = [];
  for (const symbol of [...bySymbol.keys()].sort()) {
    const symbolAlerts = bySymbol.get(symbol)!;
    const priceCrossAlerts = symbolAlerts.filter((a) => a.level !== null);
    const nonPriceAlerts = symbolAlerts.filter((a) => a.level === null);
    const params = applyCliOverrides(await resolveParamsForSymbol(symbol, config, hasConfigFile, getBeta), opts);

    for (const alert of nonPriceAlerts) {
      verdicts.push(analyzeAlert(alert, [], params));
    }

    if (priceCrossAlerts.length === 0) {
      continue;
    }

    const { start, end } = calendarRangeForSymbol(priceCrossAlerts, params);
    let bars;
    try {
      bars = await provider.getDailyBars(symbol, start, end);
    } catch (err) {
      console.error(`  ! ${symbol}: failed to fetch price history (${errorText(err)})`);
      for (const alert of priceCrossAlerts) {
        verdicts.push(providerErrorVerdict(alert, err));
      }
      continue;
    }

    for (const alert of priceCrossAlerts) {
      verdicts.push(analyzeAlert(alert, bars, params));
    }
  }

  verdicts.sort((a, b) => {
    const orderDiff = (VERDICT_ORDER[a.verdict] ?? 99) - (VERDICT_ORDER[b.verdict] ?? 99);
    if (orderDiff !== 0) return orderDiff;
    const volumeDiff = (b.volumeRatio ?? 0) - (a.volumeRatio ?? 0);
    if (volumeDiff !== 0) return volumeDiff;
    return a.alert.time.getTime() - b.alert.time.getTime();
  });

  return verdicts;
}

function timestampSuffix(now: Date): string {
  return `${localDateString(now)}_${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;
}

/**
 * Where a report lands when no --out is given. Local time on purpose: these
 * names are read by a person looking for "the one from this morning", which is
 * the one case CLAUDE.md's three-time-zones rule assigns to the machine's zone.
 */
function defaultReportPath(prefix: string, now: Date, extension = "csv"): string {
  return join("reports", `${prefix}_${timestampSuffix(now)}.${extension}`);
}

function writeReport(verdicts: BreakoutVerdict[], outPath: string): void {
  const rows = verdicts.map((v) => ({
    verdict: v.verdict,
    symbol: v.alert.symbol,
    exchange: v.alert.exchange,
    alert_time: v.alert.time.toISOString(),
    level: v.alert.level,
    close_on_alert_day: v.closeOnAlertDay,
    pct_above_level: fmt(v.pctAboveLevel),
    volume_on_alert_day: v.volumeOnAlertDay,
    avg_volume_baseline: fmt(v.avgVolumeBaseline),
    volume_ratio: fmt(v.volumeRatio),
    volume_trend_ratio: fmt(v.volumeTrendRatio),
    near_recent_high: v.nearRecentHigh,
    held_above_level: v.heldAboveLevel,
    days_held: v.daysHeld,
    notes: v.notes,
    alert_id: v.alert.alertId,
  }));
  const csvText = stringify(rows, { header: true, columns: OUTPUT_FIELDS });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, csvText);
}

function printSummary(verdicts: BreakoutVerdict[], outPath: string): void {
  const counts = new Map<string, number>();
  for (const v of verdicts) {
    counts.set(v.verdict, (counts.get(v.verdict) ?? 0) + 1);
  }
  console.log(`Wrote ${verdicts.length} rows to ${outPath}`);
  for (const verdictName of [...counts.keys()].sort((a, b) => (VERDICT_ORDER[a] ?? 99) - (VERDICT_ORDER[b] ?? 99))) {
    console.log(`  ${verdictName}: ${counts.get(verdictName)}`);
  }

  const top = verdicts.filter((v) => v.verdict === "CONFIRMED_BREAKOUT").slice(0, 10);
  if (top.length > 0) {
    console.log("\nTop confirmed breakouts:");
    for (const v of top) {
      console.log(
        `  ${v.alert.symbol.padEnd(6)} ${v.alert.time.toISOString().slice(0, 10)}  level=${v.alert.level}  ${v.notes}`
      );
    }
  }
}

async function cmdAnalyze(opts: AnalyzeOpts): Promise<void> {
  if (!opts.csv && !opts.fromAlerts) {
    console.error("Specify --csv <path> (TradingView export) or --from-alerts [path] (this engine's revisits.json).");
    process.exit(1);
  }
  if (opts.csv && opts.fromAlerts) {
    console.error("Specify only one of --csv or --from-alerts.");
    process.exit(1);
  }
  const provider = buildSchwabProvider(opts);
  const getBeta = buildBetaFetcher(opts);
  const verdicts = await runAnalyze(opts, provider, getBeta);
  const outPath = opts.out ?? defaultReportPath("breakout_report", new Date());
  writeReport(verdicts, outPath);
  printSummary(verdicts, outPath);
  const touched = updateHistory(verdicts, opts.historyDir);
  console.log(`Updated history for ${touched} ticker(s) in ${opts.historyDir}`);
}

interface AlertCommonOpts extends CommonOpts {
  alertsFile: string;
  revisitsFile: string;
}

interface RevisitApplyOpts extends AlertCommonOpts {
  /** Overrides the entry's own suggestion, as the dashboard's edit-before-applying does. */
  level?: number;
  /** dismiss only: trading days before it may come back. */
  days?: number;
  config: string;
}

interface AlertAddOpts extends AlertCommonOpts {
  symbol: string;
  level?: string;
  trailPercent?: string;
  trailAmount?: string;
  volumeAtLeast?: string;
  volumeRatio?: string;
  volumePeriod?: string;
  ma?: string;
  touch?: string | boolean;
  direction?: string;
  from?: string;
}

interface AlertListOpts extends AlertCommonOpts {
  all?: boolean;
}

async function cmdAlertAdd(opts: AlertAddOpts): Promise<void> {
  // Shared with the dashboard's queued ops, so both reject the same input.
  const parsed = parseAddInput(opts);
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(1);
  }

  const market = buildMarketData(opts);
  // A typed add says what the level should be now. Unlike `alert seed`, it
  // replaces the alert already on that side even when it sits farther out.
  const result = await addAlert(opts.alertsFile, parsed.value, market, { onConflict: "replace" });

  if (result.rejectedReason) {
    console.log(`Not added: ${result.rejectedReason}`);
    return;
  }
  const a = result.added!;
  // A new alert is a decision about the symbol, so its open fires stop asking.
  const closed = closeRevisitsForSymbol(opts.revisitsFile, a.symbol, { change: "alert.add", alertId: a.id, condition: describeAlertCondition(a) });
  if (a.kind === "volume") {
    console.log(`Added volume alert ${a.id} (${a.symbol}, ${describeVolumeCondition(a.volume)}).`);
    printClosed(closed);
    return;
  }
  if (a.kind === "ma") {
    console.log(
      `Added ma alert ${a.id} (${a.symbol}, ${describeMaAlert(a)}). ` +
        `The next check records where price sits; it can fire from the check after that.`
    );
    printClosed(closed);
    return;
  }
  const trigger = effectiveTrigger(a);
  const andVolume = a.volumeCondition ? `, then ${describeVolumeCondition(a.volumeCondition)}` : "";
  const direction = a.kind === "static" ? `, fires on ${a.direction === "either" ? "either crossing" : `${a.direction} crosses`}` : "";
  if (result.replaced) {
    console.log(
      `Replaced ${result.replaced.kind} alert ${result.replaced.id} (${describeAlertCondition(result.replaced)}) — ` +
        `added ${a.kind} alert ${a.id} (${a.symbol}, ${a.side}, trigger ${trigger}${andVolume}${direction}).`
    );
  } else {
    console.log(`Added ${a.kind} alert ${a.id} (${a.symbol}, ${a.side}, trigger ${trigger}${andVolume}${direction}).`);
  }
  printClosed(closed);
}

/** Names the queue entries an alert or holdings change closed (closeRevisitsForSymbol). */
function printClosed(ids: string[]): void {
  if (ids.length > 0) {
    console.log(`Revisit ${ids.join(", ")} marked applied.`);
  }
}

interface AlertSeedOpts extends AlertCommonOpts {
  list: string;
  log?: string;
  cacheDir: string;
  noCache?: boolean;
  config: string;
  dryRun?: boolean;
  symbol?: string[];
}

/**
 * Backdates a seeded alert to when the ticker was really first watched.
 *
 * TradingView's exports carry no creation date, so the oldest trigger on
 * record is the best available lower bound - marked approximate so the
 * narrative says "at least since July" rather than asserting a start date it
 * doesn't have. The price at that date comes out of the bars already fetched
 * for re-levelling; when the date predates that window the price is left null
 * and the narrative simply omits the percentage.
 */
function watchOriginFor(
  candidate: { firstSeenAt: string | null },
  bars: { date: Date; close: number }[]
): { watching?: WatchOrigin } {
  if (candidate.firstSeenAt === null) {
    return {};
  }
  return {
    watching: {
      since: candidate.firstSeenAt,
      approximate: true,
      priceAtStart: closeOnOrAfter(bars, candidate.firstSeenAt),
    },
  };
}

/**
 * One-time migration of the TradingView exports into this engine's store.
 *
 * Every candidate's level is re-derived against real bars: a level price has
 * already run past is replaced with a level off the recent high, while a level
 * still ahead of price is kept as-is (it is a perfectly good target and
 * re-deriving would throw it away).
 */
async function cmdAlertSeed(opts: AlertSeedOpts): Promise<void> {
  const plan = buildSeedPlan(opts.list, opts.log ?? null);
  let candidates = plan.candidates;
  if (opts.symbol && opts.symbol.length > 0) {
    const wanted = new Set(opts.symbol.map((s) => s.toUpperCase()));
    candidates = candidates.filter((c) => wanted.has(c.symbol));
  }

  console.log(
    `Read ${plan.rowsRead.list} configured alert(s) and ${plan.rowsRead.log} log event(s) ` +
      `→ ${candidates.length} candidate(s), ${plan.skipped.length} skipped.`
  );

  const provider = buildSchwabProvider(opts);
  const getBeta = buildBetaFetcher(opts);
  const rawConfig = loadTuningConfig(opts.config);
  const config: TuningConfig = rawConfig ?? {};
  const hasConfigFile = rawConfig !== null;
  const ignored = ignoredSymbols(rawConfig);

  // addAlert fetches a quote per call to infer the alert's side. Seeding
  // hundreds of symbols one at a time would be hundreds of separate requests;
  // Schwab takes them all in one, so prefetch and serve addAlert from that.
  const rawMarket = buildMarketData(opts);
  const seedSymbols = [...new Set(candidates.map((c) => c.symbol))];
  const prefetched = opts.dryRun ? new Map<string, Quote>() : await rawMarket.getQuotes(seedSymbols);
  const market: MarketData = {
    ...rawMarket,
    getQuotes: async (syms) => {
      const result = new Map<string, Quote>();
      for (const sym of syms) {
        const quote = prefetched.get(sym);
        if (quote !== undefined) result.set(sym, quote);
      }
      return result;
    },
  };

  let created = 0;
  let relevelled = 0;
  let kept = 0;
  let dropped = 0;
  let failed = 0;

  let skippedIgnored = 0;
  for (const candidate of candidates) {
    if (isIgnored(candidate.symbol, ignored)) {
      skippedIgnored++;
      continue;
    }
    const params = await resolveParamsForSymbol(candidate.symbol, config, hasConfigFile, getBeta);

    // Volume-only candidate: nothing to re-level, no bars needed.
    if (candidate.levelsSeen.length === 0 && candidate.volume !== null) {
      if (opts.dryRun) {
        console.log(`  ${candidate.symbol.padEnd(6)} volume-only  ${JSON.stringify(candidate.volume)}`);
      } else {
        await addAlert(
          opts.alertsFile,
          {
            kind: "volume",
            symbol: candidate.symbol,
            volume: candidate.volume,
            ...watchOriginFor(candidate, []),
          },
          market
        );
      }
      created++;
      continue;
    }

    const end = new Date();
    const start = new Date(end.getTime() - (params.recentHighLookbackDays + params.baselineDays + 30) * 86_400_000);
    let bars;
    try {
      bars = await provider.getDailyBars(candidate.symbol, start, end);
    } catch (err) {
      console.error(`  ! ${candidate.symbol}: failed to fetch price history (${errorText(err)})`);
      failed++;
      continue;
    }
    if (bars.length === 0) {
      console.error(`  ! ${candidate.symbol}: no bars returned`);
      failed++;
      continue;
    }

    const lastClose = bars[bars.length - 1].close;
    const { level: baseLevel, discarded } = resolveLevel(candidate, lastClose);
    if (discarded.length > 0) {
      console.log(
        `  ~ ${candidate.symbol}: dropped level(s) ${discarded.join(", ")} as a different instrument ` +
          `on the same ticker (price is ${lastClose}).`
      );
    }
    if (baseLevel === null) {
      // Every price level belonged to another instrument. If the ticker also
      // carried a volume alert, that part is still perfectly good on its own -
      // don't throw it away along with the bad levels.
      if (candidate.volume !== null) {
        console.log(
          `  - ${candidate.symbol}: no plausible price level against a price of ${lastClose}; ` +
            `seeding the volume alert alone.`
        );
        if (!opts.dryRun) {
          await addAlert(opts.alertsFile, { kind: "volume", symbol: candidate.symbol, volume: candidate.volume }, market);
        }
        created++;
      } else {
        console.log(`  - ${candidate.symbol}: no plausible level against a price of ${lastClose}; skipped.`);
      }
      dropped++;
      continue;
    }

    // suggestLevel only looks upward: it proposes the level price would have
    // to break *up* through. Applying it to a stated downside alert would
    // invert the alert's meaning - CHEF's "Crossing Down 91.00" would become a
    // breakout target at the 60d high. A downside level that price has since
    // risen above is still exactly the level you want to be warned about, so
    // downside candidates keep theirs.
    const suggestion = candidate.side === "below" ? null : suggestLevel(bars, baseLevel, params);
    const level = suggestion?.suggestedLevel ?? baseLevel;
    if (suggestion?.suggestedLevel != null) {
      relevelled++;
    } else {
      kept++;
    }

    if (opts.dryRun) {
      const note =
        suggestion === null
          ? `${level}  (unchanged — downside alert, level kept)`
          : suggestion.suggestedLevel !== null
            ? `${baseLevel} → ${level}  (${suggestion.basis})`
            : `${level}  (unchanged — ${suggestion.basis})`;
      const vol = candidate.volume ? `, then ${describeVolumeCondition(candidate.volume)}` : "";
      console.log(`  ${candidate.symbol.padEnd(6)} ${seedDirection(candidate.side).padEnd(6)} ${note}${vol}`);
      created++;
      continue;
    }

    const result = await addAlert(
      opts.alertsFile,
      {
        kind: "static",
        symbol: candidate.symbol,
        level,
        // A stated "Crossing Down" stays a downward alert; everything else is the default.
        direction: seedDirection(candidate.side),
        ...(candidate.volume ? { volume: candidate.volume } : {}),
        ...watchOriginFor(candidate, bars),
      },
      market
    );
    if (result.rejectedReason) {
      console.error(`  ! ${candidate.symbol}: ${result.rejectedReason}`);
      failed++;
      continue;
    }
    created++;
  }

  console.log(
    `\n${opts.dryRun ? "Would create" : "Created"} ${created} alert(s): ` +
      `${relevelled} re-levelled off the recent high, ${kept} kept at their TradingView level` +
      (dropped > 0 ? `, ${dropped} dropped (implausible level)` : "") +
      (failed > 0 ? `, ${failed} failed` : "") +
      (skippedIgnored > 0 ? `, ${skippedIgnored} on the ignore list` : "") +
      "."
  );
  if (plan.skipped.length > 0) {
    const byReason = new Map<string, number>();
    for (const s of plan.skipped) {
      byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
    }
    console.log("\nNot seeded:");
    for (const [reason, count] of byReason) {
      console.log(`  ${String(count).padStart(3)}  ${reason}`);
    }
  }
}

function cmdAlertList(opts: AlertListOpts): void {
  const alerts = listAlerts(opts.alertsFile, { all: opts.all });
  if (alerts.length === 0) {
    console.log("No alerts.");
    return;
  }
  for (const a of alerts) {
    if (a.kind === "volume") {
      console.log(`${a.id}  volume   ${a.symbol.padEnd(6)}        status=${a.status} ${describeVolumeCondition(a.volume)}`);
      continue;
    }
    if (a.kind === "ma") {
      const side = a.lastSide ?? "-";
      console.log(
        `${a.id}  ma       ${a.symbol.padEnd(6)} ${side.padEnd(5)} ${describeMaAlert(a)} ` +
          `status=${a.status} average=${a.lastLevel ?? "-"}`
      );
      continue;
    }
    const anchor = a.kind === "static" ? a.level : a.near;
    const trail = a.kind === "trailing" ? `${a.trailValue}${a.trailType === "percent" ? "%" : "$"}` : "-";
    const andVolume = a.volumeCondition ? `, then ${describeVolumeCondition(a.volumeCondition)}` : "";
    const direction = a.kind === "static" ? ` direction=${a.direction}` : "";
    console.log(
      `${a.id}  ${a.kind.padEnd(8)} ${a.symbol.padEnd(6)} ${a.side.padEnd(5)} ` +
        `anchor=${anchor} trail=${trail}${direction} status=${a.status} trigger=${effectiveTrigger(a)}${andVolume}`
    );
  }
}

function cmdAlertRemove(id: string, opts: AlertCommonOpts): void {
  const found = removeAlert(opts.alertsFile, id);
  if (found.alert === null) {
    console.error(found.error);
    process.exit(1);
  }
  const a = found.alert;
  console.log(`Removed ${a.kind} alert ${a.id} (${a.symbol}: ${describeAlertCondition(a)}).`);
  printClosed(closeRevisitsForSymbol(opts.revisitsFile, a.symbol, { change: "alert.remove", alertId: a.id, condition: describeAlertCondition(a) }));
}

interface AlertEditOpts extends AlertCommonOpts {
  level?: string;
  clearLevel?: boolean;
  direction?: string;
  trailPercent?: string;
  trailAmount?: string;
  volumeAtLeast?: string;
  volumeRatio?: string;
  volumePeriod?: string;
  clearVolume?: boolean;
  ma?: string;
  touch?: string;
  from?: string;
}

/** Exits unless `raw` is a positive number. */
/** Stands in when an edit needs no quote, so it works without a Schwab login. */
const OFFLINE_MARKET: MarketData = {
  getQuotes: () => Promise.reject(new Error("This edit should not need a quote.")),
  getIntradayBars: () => Promise.reject(new Error("This edit should not need bars.")),
  getDailyBars: () => Promise.reject(new Error("This edit should not need bars.")),
};

async function cmdAlertEdit(id: string, opts: AlertEditOpts): Promise<void> {
  // Shared with the dashboard's queued ops, so both reject the same input.
  const parsed = parseAlertEdit(opts);
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(1);
  }
  const edit = parsed.value;
  if (Object.keys(edit).length === 0) {
    console.error("Nothing to change. See 'alert edit --help' for what can be edited.");
    process.exit(1);
  }

  // Only a moved level needs a live quote.
  const market = edit.level !== undefined && edit.level !== null ? buildMarketData(opts) : OFFLINE_MARKET;
  const result = await editAlert(opts.alertsFile, id, edit, market);
  if (result.rejectedReason) {
    console.error(`Not edited: ${result.rejectedReason}`);
    process.exit(1);
  }
  const a = result.edited!;
  console.log(`Edited ${a.kind} alert ${a.id} (${a.symbol}).`);
  console.log(`  was: ${describeAlertCondition(result.before!)}`);
  console.log(`  now: ${describeAlertCondition(a)}`);
  if (result.replaced) {
    console.log(
      `Cancelled ${result.replaced.kind} alert ${result.replaced.id} (${describeAlertCondition(result.replaced)}): ` +
        `the new level is closer to price on the same side.`
    );
  }
  if (edit.ma !== undefined) {
    console.log("The next check records where price sits against the new average; it can fire from the check after that.");
  }
  // Editing the alert is the decision the symbol's open queue entries were waiting on.
  printClosed(closeRevisitsForSymbol(opts.revisitsFile, a.symbol, editClosure(result.before!, a)));
}

/** Levenshtein distance, for suggesting a command when a "symbol" looks like a typo of one. */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

const SYMBOL_VIEW_ALERTS_FILE = "alerts.json";
const SYMBOL_VIEW_REVISITS_FILE = "revisits.json";

/**
 * `equity-watch TSLA`. Any first word that isn't a command lands here, so a
 * mistyped command would otherwise answer "none" as if it were a ticker, and a
 * missing store would look like a ticker with no alerts. Both get said.
 */
function cmdShowSymbol(program: Command, symbol: string | undefined): void {
  if (symbol === undefined) {
    program.help();
  }
  if (!existsSync(SYMBOL_VIEW_ALERTS_FILE)) {
    console.error(`No ${SYMBOL_VIEW_ALERTS_FILE} in ${process.cwd()}. Run this from the equity-watch directory.`);
    process.exit(1);
  }
  const alerts = loadAlerts(SYMBOL_VIEW_ALERTS_FILE);
  console.log(renderSymbolAlerts(symbol, alerts, loadRevisits(SYMBOL_VIEW_REVISITS_FILE)));

  const word = symbol.toLowerCase();
  if (liveAlertsFor(symbol, alerts).length === 0 && word.length >= 4 && normalizeSymbolQuery(symbol) === symbol.toUpperCase()) {
    const similar = program.commands
      .map((c) => c.name())
      .find((name) => editDistance(word, name) <= Math.max(1, Math.floor(name.length / 4)));
    if (similar !== undefined) {
      console.log(`(Did you mean the '${similar}' command?)`);
    }
  }
}

interface AlertCheckOpts extends AlertCommonOpts {
  regularOnly?: boolean;
  ignoreHours?: boolean;
  cacheDir: string;
  config: string;
  holdingsFile: string;
  profileCacheDir: string;
}

/**
 * The session to check in, established before spending any quote requests:
 * outside market hours the quotes are stale and a "trigger" would just be
 * yesterday's close re-crossing a level. `skip` when this isn't a session to
 * poll in (and says so). Shared by `alert check` and `spreads check`.
 */
async function pollSession(
  opts: CommonOpts & { regularOnly?: boolean; ignoreHours?: boolean },
  now: Date
): Promise<{ skip: boolean; session: Session | null }> {
  const allowed = opts.regularOnly ? REGULAR_SESSIONS : EXTENDED_SESSIONS;
  if (opts.ignoreHours) return { skip: false, session: null };
  try {
    const hours = await getMarketHoursCached(opts, marketDate(now));
    const session = sessionAt(hours, now);
    if (!isPollable(session, allowed)) {
      const waitMs = msUntilNextSession(hours, now, allowed);
      const next =
        waitMs === null
          ? "no further session today"
          : `next session opens in ${Math.round(waitMs / 60_000)} min`;
      console.log(`Skipped: ${describeSession(session)} (${next}). No quotes fetched.`);
      return { skip: true, session };
    }
    return { skip: false, session };
  } catch (err) {
    // A hours lookup failure shouldn't take the poller down; fall through
    // and check anyway, but say so rather than silently claiming a session.
    console.error(`  ! market-hours lookup failed (${errorText(err)}); checking anyway.`);
    return { skip: false, session: null };
  }
}

async function cmdAlertCheck(opts: AlertCheckOpts): Promise<void> {
  const now = new Date();
  const { skip, session } = await pollSession(opts, now);
  if (skip) return;

  const alerts = loadAlerts(opts.alertsFile);
  const config = loadTuningConfig(opts.config);
  const ignored = ignoredSymbols(config);
  const market = recordingListings(buildMarketData(opts), opts.profileCacheDir);
  // The whole queue, not just open entries: a fire's window and a new fire's
  // place in the queue are both judged against what came before.
  const stored = loadRevisits(opts.revisitsFile);
  const { checked, triggered, revisits, followUps, updatedRevisits, warnings, unconfirmed, regularPrices } = await checkAlerts(
    alerts,
    market,
    [new ConsoleNotifier()],
    session,
    ignored,
    buildBaselineResolver(market),
    buildDailyHistoryResolver(market),
    {
      existingRevisits: stored,
      reversionWindowDays: (symbol) => reversionWindowFor(symbol, config),
      exchanges: knownExchanges(opts.profileCacheDir, listCachedProfiles(opts.profileCacheDir)),
    }
  );
  for (const warning of warnings) {
    console.error(`  ! ${warning}`);
  }
  for (const line of unconfirmed) {
    console.log(`  ? ${line}`);
  }
  for (const event of followUps) {
    console.log(describeFollowUpEvent(event));
  }
  saveAlerts(opts.alertsFile, alerts);
  // Each alert's gap in ATRs, for the Alerts page and the drift rule. After the fires, so a
  // check's own quotes and bars go out first.
  const atrStore = await refreshAlertAtrs(opts, alerts, ignored, now);
  const settings = queueSettings(config);
  const atrs = currentAtrs(atrStore, marketDate(now));
  const held = heldSymbolsOf(loadHoldingsStore(opts.holdingsFile));
  // Levels far enough behind follow price on their own (follow.ts), on regular
  // prices only like the queue rules, and before them, so an alert that moved
  // isn't also raised as a drift.
  const followed = followLevels(alerts, [...stored, ...revisits], regularPrices, atrs, held, ignored, now, settings);
  for (const line of followed.lines) {
    console.log(line);
  }
  if (followed.changes.length > 0) {
    saveAlerts(opts.alertsFile, alerts);
    appendAutoChanges(followed.changes);
  }
  // After the fires, so a fire this check is new, can be accelerating, and
  // closes its alert's drift.
  const queue = applyQueueRules([...stored, ...revisits], alerts, regularPrices, now, settings, ignored, { atrs, held });
  for (const line of queue.lines) {
    console.log(line);
  }
  // Where a stop placed at each fire would have sat: this check's fires first,
  // then any backlog, a few dozen lookups a run.
  const withAtr = await fillRevisitAtrs(opts, [...stored, ...revisits]);
  // Follow-ups and the queue rules change stored entries in place, so saving
  // the loaded array carries them.
  if (revisits.length > 0 || updatedRevisits.length > 0 || queue.created.length > 0 || queue.changed.length > 0 || withAtr.length > 0 || followed.closed.length > 0) {
    saveRevisits(opts.revisitsFile, [...stored, ...revisits, ...queue.created]);
  }
  console.log(
    `Checked ${checked} alert(s), ${triggered.length} triggered, ${followUps.length} later crossing(s) folded onto earlier fires. ` +
      `All ${checked} remain live; ${revisits.length} entry(ies) queued for revisit.`
  );
  if (triggered.length > 0) {
    const outPath = defaultReportPath("alert_triggers", new Date());
    writeAlertTriggerReport(triggered, outPath, knownExchanges(opts.profileCacheDir, listCachedProfiles(opts.profileCacheDir)));
    console.log(`Wrote ${triggered.length} triggered alert(s) to ${outPath}`);
    const open = listRevisits(opts.revisitsFile).filter((e) => e.followUpOf === undefined).length;
    console.log(`Queue is now ${open} open — 'alert revisit list' to review.`);
  }
}

interface SpreadsOpts extends CommonOpts {
  spreadStopsFile: string;
  file: string;
  paperFile: string;
  regularOnly?: boolean;
  ignoreHours?: boolean;
}

/**
 * `spreads sync`: reconcile the spread stops with spread-book's files, the real
 * book's and the paper book's, each against its own stops only. Fetches nothing.
 */
function cmdSpreadsSync(opts: SpreadsOpts): void {
  syncSpreadBook(opts, opts.file, "real");
  syncSpreadBook(opts, opts.paperFile, "paper");
}

function syncSpreadBook(opts: SpreadsOpts, file: string, book: SpreadBook): void {
  const name = book === "paper" ? "Paper spread stops" : "Spread stops";
  // Paper trading is optional: no paper file is the usual case, not news.
  if (book === "paper" && !existsSync(file)) return;
  const read = readSpreadFile(file);
  if (!read.ok) {
    console.log(`${name} unchanged: ${read.reason}.`);
    return;
  }
  if (read.file.book !== book) {
    console.log(`${name} unchanged: ${file} is the ${read.file.book} book's file.`);
    return;
  }
  const store = loadSpreadStops(opts.spreadStopsFile);
  // An older file than the last one synced (a republished old snapshot, or a
  // restored backup) would move the levels back. Ignore it.
  const last = syncedFromOf(store, book);
  if (last !== null && read.file.generatedAt < last) {
    console.log(`${name} unchanged: ${file} is from ${read.file.generatedAt}, older than the last sync (${last}).`);
    return;
  }
  const r = syncSpreadStops(store, read.file, new Date());
  saveSpreadStops(opts.spreadStopsFile, r.store);
  const tag = book === "paper" ? "paper " : "";
  for (const s of r.added) console.log(`  + ${tag}${spreadLabel(s)}: stop level ${s.level} (${s.direction === "down" ? "below" : "above"})`);
  for (const { stop, from } of r.relevelled) console.log(`  ~ ${tag}${spreadLabel(stop)}: ${from} -> ${stop.level}`);
  for (const s of r.cancelled) console.log(`  - ${tag}${spreadLabel(s)}: spread closed, stop cancelled`);
  const live = r.store.stops.filter((s) => s.status === "live" && bookOf(s) === book).length;
  console.log(
    `${name}: ${live} live from spread-book's ${read.file.generatedAt} snapshot; ` +
      `${r.added.length} added, ${r.relevelled.length} moved, ${r.cancelled.length} cancelled, ${r.kept.length} kept without a level today.`
  );
}

/** `spreads check`: judge the spread stops against live prices. */
async function cmdSpreadsCheck(opts: SpreadsOpts): Promise<void> {
  const store = loadSpreadStops(opts.spreadStopsFile);
  if (!store.stops.some((s) => s.status === "live")) {
    console.log("No live spread stops.");
    return;
  }
  const now = new Date();
  const { skip, session } = await pollSession(opts, now);
  if (skip) return;
  const r = await checkSpreadStops(store, buildMarketData(opts), session, now);
  for (const warning of r.warnings) console.error(`  ! ${warning}`);
  for (const { stop, fire } of r.fired) console.log(`  ! SPREAD STOP ${describeSpreadFire(stop, fire)}`);
  saveSpreadStops(opts.spreadStopsFile, store);
  console.log(`Checked ${r.checked} spread stop(s), ${r.fired.length} fired.`);
}

function cmdSpreadsList(opts: SpreadsOpts): void {
  const store = loadSpreadStops(opts.spreadStopsFile);
  const live = store.stops.filter((s) => s.status === "live");
  if (live.length === 0) {
    console.log("No live spread stops.");
    return;
  }
  console.log(`Spread stops, levels from spread-book's ${store.syncedFrom ?? "?"} snapshot:`);
  for (const s of live) {
    const fire = fireAtLevel(s);
    console.log(
      `  ${((bookOf(s) === "paper" ? "paper " : "") + spreadLabel(s)).padEnd(30)} ${s.direction === "down" ? "below" : "above"} ${String(s.level).padEnd(9)} ` +
        `spread $${s.spread.stopDebit.toFixed(2)}${fire === null ? "" : `  FIRED ${fire.at} at ${fire.price}`}`
    );
  }
}

interface RevisitRulesOpts extends AlertCommonOpts {
  holdingsFile: string;
  config: string;
}

/**
 * `alert revisit rules`: the queue rules (queueRules.ts) once, now, judged on
 * each symbol's last regular-session trade. `alert check` already runs them in
 * the regular session; this is for outside it, when the quote's lastPrice is a
 * hint but the session's own last trade is still a real price: a weekend
 * review, or a first run after a change to the rules.
 */
interface RevisitStopOutsOpts extends AlertCommonOpts {
  since: string;
  holdingsFile: string;
  dryRun?: boolean;
}

function cmdRevisitStopOuts(opts: RevisitStopOutsOpts): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.since)) {
    console.error(`Bad --since "${opts.since}": expected YYYY-MM-DD.`);
    process.exit(1);
  }
  const sales = (loadHoldingsStore(opts.holdingsFile).sales ?? []).filter((s) => s.soldOn >= opts.since);
  const alerts = loadAlerts(opts.alertsFile);
  const created = opts.dryRun ? stopOutEntries(loadRevisits(opts.revisitsFile), alerts, sales) : queueStopOuts(opts.revisitsFile, alerts, sales);
  for (const e of created) {
    console.log(`  ${e.symbol}: ${opts.dryRun ? "would queue" : "queued"} its stop-out against ${describeAlertCondition(alerts.find((a) => a.id === e.alertId)!)}${opts.dryRun ? "" : ` (revisit ${e.id})`}.`);
  }
  const stopSales = sales.filter((s) => s.stopHit !== undefined).length;
  console.log(`${created.length} of ${stopSales} stop sale(s) since ${opts.since} ${opts.dryRun ? "would be queued" : "queued"}; the rest are queued already or have no live alert.`);
}

async function cmdRevisitRules(opts: RevisitRulesOpts): Promise<void> {
  const now = new Date();
  const alerts = loadAlerts(opts.alertsFile);
  const config = loadTuningConfig(opts.config);
  const ignored = ignoredSymbols(config);
  const symbols = [...new Set(alerts.filter((a) => a.status === "live" && !ignored.has(a.symbol.toUpperCase())).map((a) => a.symbol))];
  const quotes = await buildMarketData(opts).getQuotes(symbols);
  const prices = new Map<string, number>();
  for (const [symbol, quote] of quotes) {
    if (quote.regularPrice !== undefined) prices.set(symbol, quote.regularPrice);
  }
  const stored = loadRevisits(opts.revisitsFile);
  const result = applyQueueRules(stored, alerts, prices, now, queueSettings(config), ignored, {
    atrs: currentAtrs(loadAtrStore(), marketDate(now)),
    held: heldSymbolsOf(loadHoldingsStore(opts.holdingsFile)),
  });
  for (const line of result.lines) {
    console.log(line);
  }
  if (result.created.length > 0 || result.changed.length > 0) {
    saveRevisits(opts.revisitsFile, [...stored, ...result.created]);
  }
  const reopened = result.changed.filter((e) => e.status === "open" && e.reminder?.at === now.toISOString()).length;
  console.log(
    `Judged ${prices.size} symbol(s) on their last regular-session trade: ${result.created.length} drift(s) raised, ` +
      `${reopened} dismissal(s) back in the queue, ${result.changed.length} entry(ies) changed in all.`
  );
}

/** One terminal line for a folded crossing. Template-only, like the rest of the CLI's output. */
function describeFollowUpEvent(event: FollowUpEvent): string {
  const { entry, followUp, reversal } = event;
  const fired = entryDirection(entry);
  const firedOn = localDateString(new Date(entry.triggeredAt));
  const what = fired === null ? "fire" : `${fired} fire`;
  if (reversal) {
    return (
      `  ~ ${entry.symbol} crossed back ${sideOf(followUp.direction)} ${entry.levelAtTrigger} at ${followUp.price}: ` +
      `reversal of the ${what} on ${firedOn} (revisit ${entry.id})`
    );
  }
  return (
    `  ~ ${entry.symbol} crossed ${sideOf(followUp.direction)} ${entry.levelAtTrigger} again at ${followUp.price}: ` +
    `crossing ${entry.followUps?.length ?? 1} since the ${what} on ${firedOn} (revisit ${entry.id})`
  );
}

/** The follow-up line under a revisit entry, or null when nothing crossed after it fired. */
function describeFollowUps(entry: RevisitEntry): string | null {
  const followUps = entry.followUps ?? [];
  if (followUps.length === 0) {
    return null;
  }
  const parts = [`${followUps.length} later crossing(s)`];
  const reversal = reversalOf(entry);
  if (reversal !== null) {
    parts.push(`reversed ${sideOf(reversal.direction)} the level at ${reversal.price} on ${localDateString(new Date(reversal.at))}`);
  }
  parts.push(endedOnFiredSide(entry) ? "last crossing left price on the side it fired to" : "last crossing left price back across the level");
  return parts.join("; ");
}

interface RevisitListOpts extends AlertCommonOpts {
  status: string;
  limit?: number;
  holdingsFile: string;
  config: string;
}

function cmdRevisitList(opts: RevisitListOpts): void {
  const status = opts.status === "all" ? "all" : (opts.status as "open" | "applied" | "dismissed");
  // Entries the migration folded are crossings already listed under their fire.
  const matching = listRevisits(opts.revisitsFile, { status });
  // The same order and reasons as the dashboard's queue (queueRules.ts).
  const heldSymbols = heldSymbolsOf(loadHoldingsStore(opts.holdingsFile));
  const settings = queueSettings(loadTuningConfig(opts.config));
  const now = new Date();
  const ranked = matching
    .filter((e) => e.followUpOf === undefined)
    .map((entry) => ({ entry, rank: queueRank(entry, heldSymbols.has(entry.symbol.toUpperCase()), now, settings) }))
    .sort(compareRanked);
  const entries = ranked.map((r) => r.entry);
  const rankOf = new Map(ranked.map((r) => [r.entry, r.rank]));
  const hidden = matching.length - entries.length;
  if (entries.length === 0) {
    console.log(`No ${opts.status} revisit entries.`);
    return;
  }
  const shown = opts.limit ? entries.slice(0, opts.limit) : entries;
  console.log(
    `${entries.length} ${opts.status} entry(ies)${shown.length < entries.length ? `, showing ${shown.length}` : ""}` +
      `${hidden > 0 ? ` (${hidden} folded into earlier fires, not shown)` : ""}:\n`
  );
  for (const e of shown) {
    const rank = rankOf.get(e)!;
    const pri = String(rank.priority).padStart(5);
    const level = e.levelAtTrigger === null ? "-" : String(e.levelAtTrigger);
    const direction = entryDirection(e);
    const fired =
      e.reason === "drift"
        ? `drifted from ${level} (${e.drift ? driftText(e.drift) : "?"} the wrong side)`
        : e.reason === "stopped"
          ? `stopped out, alert at ${level}, sold`
          : direction === null
          ? `fired ${level}`
          : `fired ${direction} through ${level}`;
    console.log(`${pri}  ${e.id}  ${e.symbol.padEnd(6)} ${e.kind.padEnd(8)} ${fired} @ ${e.triggerPrice} on ${e.triggeredAt.slice(0, 10)}`);
    const followUpLine = describeFollowUps(e);
    if (followUpLine !== null) {
      console.log(`         ${followUpLine}`);
    }
    if (e.suggestedLevel !== null) {
      console.log(`         suggested new level: ${e.suggestedLevel}${e.suggestionBasis ? ` (${e.suggestionBasis})` : ""}`);
    }
    console.log(`         ${rank.why}`);
    if (e.signals !== null) {
      console.log(`         ${explainPriority(e.signals)}`);
    }
  }
  console.log(`\nApply a suggestion with 'alert revisit apply <id>', or drop it with 'alert revisit dismiss <id>'.`);
}

interface RevisitRelevelOpts extends AlertCommonOpts {
  cacheDir: string;
  noCache?: boolean;
  config: string;
  holdingsFile: string;
  symbol?: string[];
}

/**
 * Fills in each open entry's suggested level and priority score. Separate
 * from `alert check` on purpose: checks run every few minutes off live
 * quotes and must stay cheap, while this needs daily bars per symbol and
 * only has anything new to say once a day.
 */
async function cmdRevisitRelevel(opts: RevisitRelevelOpts): Promise<void> {
  // Folded entries are crossings, not fires: their fire carries the level and gets the score.
  let entries = listRevisits(opts.revisitsFile, { status: "open" }).filter((e) => e.followUpOf === undefined);
  if (opts.symbol && opts.symbol.length > 0) {
    const wanted = new Set(opts.symbol.map((s) => s.toUpperCase()));
    entries = entries.filter((e) => wanted.has(e.symbol.toUpperCase()));
  }
  if (entries.length === 0) {
    console.log("No open revisit entries to re-level.");
    return;
  }

  const provider = buildSchwabProvider(opts);
  const getBeta = buildBetaFetcher(opts);
  const rawConfig = loadTuningConfig(opts.config);
  const config: TuningConfig = rawConfig ?? {};
  const hasConfigFile = rawConfig !== null;

  const heldSymbols = heldSymbolsOf(loadHoldingsStore(opts.holdingsFile));
  const now = new Date();

  const bySymbol = new Map<string, RevisitEntry[]>();
  for (const e of entries) {
    bySymbol.set(e.symbol, [...(bySymbol.get(e.symbol) ?? []), e]);
  }

  const all = loadRevisits(opts.revisitsFile);
  let scored = 0;
  let suggested = 0;
  let failed = 0;

  for (const symbol of [...bySymbol.keys()].sort()) {
    const symbolEntries = bySymbol.get(symbol)!;
    const params = await resolveParamsForSymbol(symbol, config, hasConfigFile, getBeta);

    // Volume-only entries carry no level and bridge to nothing, so there is no
    // date range to fetch against - asking anyway yields Math.min() of an
    // empty array (Infinity) and an invalid Date. They are still scored below
    // on staleness and position; they just get no bars and no suggestion.
    const breakoutAlerts = revisitsToBreakoutAlerts(symbolEntries);
    let bars: PriceBar[] = [];
    if (breakoutAlerts.length > 0) {
      const { start, end } = calendarRangeForSymbol(breakoutAlerts, params);
      try {
        bars = await provider.getDailyBars(symbol, start, end);
      } catch (err) {
        console.error(`  ! ${symbol}: failed to fetch price history (${errorText(err)})`);
        failed += symbolEntries.length;
        continue;
      }
    }

    for (const entry of symbolEntries) {
      const target = all.find((e) => e.id === entry.id)!;
      const patch = relevelEntry(entry, bars, params, heldSymbols, now, queueSettings(rawConfig).proposeAtr);
      applyRelevelPatch(target, patch);
      scored++;
      if (patch.suggestedLevel !== null) {
        suggested++;
      }
    }
  }

  saveRevisits(opts.revisitsFile, all);
  console.log(
    `Scored ${scored} open entry(ies); ${suggested} carry a new suggested level` +
      (failed > 0 ? `, ${failed} failed to fetch` : "") + "."
  );
  console.log("'alert revisit list' to review, highest priority first.");
}

function cmdRevisitResolve(id: string, action: "applied" | "dismissed", opts: RevisitApplyOpts): void {
  if (action === "dismissed") {
    const entry = loadRevisits(opts.revisitsFile).find((e) => e.id === id);
    if (entry === undefined) {
      console.error(`No revisit entry with id ${id}.`);
      process.exit(1);
    }
    const parsed = parseRevisitDismiss(opts.days === undefined ? {} : { days: opts.days });
    if (!parsed.ok) {
      console.error(parsed.error);
      process.exit(1);
    }
    const entries = loadRevisits(opts.revisitsFile);
    dismissWithSnooze(entries.find((e) => e.id === id)!, parsed.value.days, queueSettings(loadTuningConfig(opts.config)));
    saveRevisits(opts.revisitsFile, entries);
    console.log(`Dismissed revisit ${id} (${entry.symbol}). The alert itself is untouched and still live. ${snoozeText(entries.find((e) => e.id === id)!.snoozeDays)}`);
    return;
  }

  // Every refusal below is the shared function's, so `alert revisit apply` and
  // the dashboard's queued revisit.apply reject the same cases in the same words.
  const result = applyRevisitLevel(opts.alertsFile, opts.revisitsFile, id, opts.level);
  if (!result.ok) {
    console.error(result.reason);
    process.exit(1);
  }
  const { entry, alertId, from, to, alsoClosed } = result.value;
  console.log(`${entry.symbol}: alert ${alertId} re-levelled ${from} → ${to}. Revisit ${[id, ...alsoClosed].join(", ")} marked applied.`);
}

interface MigrateDirectionsOpts extends AlertCommonOpts {
  config: string;
}

/**
 * One-time move onto directional alerts: every static alert becomes "up", and
 * the queue's back-and-forth crossings fold onto the fires they followed.
 * Safe to re-run; see migrateDirectionStores.
 */
function cmdAlertMigrateDirections(opts: MigrateDirectionsOpts): void {
  const config = loadTuningConfig(opts.config);
  const result = migrateDirectionStores(opts.alertsFile, opts.revisitsFile, (symbol) => reversionWindowFor(symbol, config));
  for (const backup of result.backups) {
    console.log(`Backed up to ${backup}`);
  }
  console.log(
    `Static alerts: ${result.staticAlerts}, ${result.directionsChanged} set to direction "up" ` +
      `(${result.staticAlerts - result.directionsChanged} already were).`
  );
  const { fold } = result;
  console.log(
    `Revisit queue: ${fold.directionsRecorded} entry(ies) given a direction, ${fold.folded} folded onto ` +
      `${fold.anchorsWithFollowUps} earlier fire(s), ${fold.dismissed} open crossing(s) against the alert's direction dismissed.`
  );
}

interface HoldingsCommonOpts extends CommonOpts {
  holdingsFile: string;
}

/** The holdings commands that change a lot or stop, which close the symbol's open queue entries. */
interface HoldingsChangeOpts extends HoldingsCommonOpts {
  revisitsFile: string;
}

interface HoldingsAddLotOpts extends HoldingsChangeOpts {
  symbol: string;
  count: string;
  basis: string;
  date?: string;
}

interface HoldingsListOpts extends HoldingsCommonOpts {
  symbol?: string;
}

interface HoldingsStopAddOpts extends HoldingsCommonOpts {
  symbol: string;
  price: string;
  count?: string;
}

function cmdHoldingsAddLot(opts: HoldingsAddLotOpts): void {
  const lot = addLot(opts.holdingsFile, {
    symbol: opts.symbol,
    count: parseFloat(opts.count),
    basisPerShare: parseFloat(opts.basis),
    purchaseDate: opts.date,
  });
  console.log(`Added lot ${lot.id}: ${lot.count} ${lot.symbol} @ ${lot.basisPerShare} on ${lot.purchaseDate}.`);
  console.log(`Its price alert moves to 10% above the purchase at the next \`holdings cover\` (each scheduled check runs it).`);
  printClosed(closeRevisitsForSymbol(opts.revisitsFile, lot.symbol, { change: "lot.add" }));
}

function cmdHoldingsList(opts: HoldingsListOpts): void {
  const store = loadHoldingsStore(opts.holdingsFile);
  const symbols = [...new Set(store.lots.map((l) => l.symbol))]
    .filter((s) => !opts.symbol || s.toUpperCase() === opts.symbol.toUpperCase())
    .sort();
  if (symbols.length === 0) {
    console.log("No holdings.");
    return;
  }
  for (const symbol of symbols) {
    const info = computeBasis(store.lots, symbol)!;
    const stops = store.stops.filter((s) => s.symbol === symbol);
    const stopSummary =
      stops.length === 0 ? "no stops" : stops.map((s) => `$${s.stopPrice}(${s.count ?? info.totalCount})`).join(", ");
    console.log(
      `${symbol.padEnd(6)} count=${info.totalCount} basis=${info.blendedBasis.toFixed(2)} ` +
        `last_purchase=${info.lastPurchaseDate} stops=[${stopSummary}]`
    );
  }
}

function cmdHoldingsStopAdd(opts: HoldingsStopAddOpts): void {
  const stop = addStop(opts.holdingsFile, {
    symbol: opts.symbol,
    stopPrice: parseFloat(opts.price),
    count: opts.count !== undefined ? parseFloat(opts.count) : null,
  });
  console.log(`Added stop ${stop.id}: ${stop.symbol} @ ${stop.stopPrice} (${stop.count ?? "all"} shares).`);
}

function cmdHoldingsStopList(opts: HoldingsListOpts): void {
  const store = loadHoldingsStore(opts.holdingsFile);
  const stops = store.stops.filter((s) => !opts.symbol || s.symbol.toUpperCase() === opts.symbol.toUpperCase());
  if (stops.length === 0) {
    console.log("No stops.");
    return;
  }
  for (const s of stops) {
    console.log(`${s.id}  ${s.symbol.padEnd(6)} stop=${s.stopPrice} count=${s.count ?? "all"}`);
  }
}

function cmdHoldingsStopRemove(id: string, opts: HoldingsCommonOpts): void {
  const stop = loadHoldingsStore(opts.holdingsFile).stops.find((s) => s.id === id);
  if (stop === undefined || !removeStop(opts.holdingsFile, id)) {
    console.log(`No stop with id ${id}.`);
    return;
  }
  console.log(`Removed stop ${id}.`);
}

async function cmdHoldingsCheck(opts: HoldingsCommonOpts & { config: string; profileCacheDir: string }): Promise<void> {
  const store = loadHoldingsStore(opts.holdingsFile);
  const market = buildMarketData(opts);
  const ignored = ignoredSymbols(loadTuningConfig(opts.config));
  const { checked, triggered, ignored: skipped } = await checkHoldings(
    store,
    market,
    [new ConsoleHoldingsNotifier()],
    new Date(),
    ignored
  );
  saveHoldingsStore(opts.holdingsFile, store);
  console.log(
    `Checked ${checked} holding(s), ${triggered.length} triggered` +
      (skipped > 0 ? ` (${skipped} on the ignore list)` : "") +
      "."
  );
  if (triggered.length > 0) {
    const outPath = defaultReportPath("holdings_alerts", new Date());
    writeHoldingsAlertReport(triggered, outPath, knownExchanges(opts.profileCacheDir, listCachedProfiles(opts.profileCacheDir)));
    console.log(`Wrote ${triggered.length} holdings alert(s) to ${outPath}`);
  }
}

interface ProfileCommonOpts {
  fmpApiKey?: string;
  cacheDir: string;
}

function buildFmpProvider(opts: ProfileCommonOpts): FmpProvider {
  const apiKey = opts.fmpApiKey ?? process.env.FMP_API_KEY;
  if (!apiKey) {
    console.error("Missing FMP API key. Set FMP_API_KEY in a .env file (or env var) or pass --fmp-api-key.");
    process.exit(1);
  }
  return new FmpProvider(apiKey);
}

interface ProfileFetchOpts extends ProfileCommonOpts {
  symbol?: string[];
  csv?: string[];
  allKnown?: boolean;
  refresh?: boolean;
  historyDir: string;
  holdingsFile: string;
  alertsFile: string;
}

async function cmdProfileFetch(opts: ProfileFetchOpts): Promise<void> {
  const symbols = new Set<string>((opts.symbol ?? []).map((s) => s.toUpperCase()));
  for (const csvPath of opts.csv ?? []) {
    for (const alert of parseAlerts(csvPath)) {
      symbols.add(alert.symbol);
    }
  }
  if (opts.allKnown) {
    for (const s of gatherKnownSymbols({ historyDir: opts.historyDir, holdingsFile: opts.holdingsFile, alertsFile: opts.alertsFile })) {
      symbols.add(s);
    }
  }
  if (symbols.size === 0) {
    console.error("Specify --symbol, --csv, and/or --all-known.");
    process.exit(1);
  }

  const provider = buildFmpProvider(opts);
  const budget = new DailyBudget(join(opts.cacheDir, "_budget.json"), FMP_FREE_DAILY_LIMIT);

  let fetched = 0;
  let skipped = 0;
  let budgetExhausted = 0;
  let failed = 0;
  for (const symbol of [...symbols].sort()) {
    if (!profileNeedsFetch(loadCachedProfile(opts.cacheDir, symbol), opts.refresh === true)) {
      skipped++;
      continue;
    }
    if (!budget.consume()) {
      budgetExhausted++;
      continue;
    }
    try {
      const profile = await provider.getProfile(symbol);
      if (profile) {
        saveCachedProfile(opts.cacheDir, profile);
        fetched++;
        console.log(`  ${symbol}: ${profile.sector ?? "?"} / ${profile.industry ?? "?"}`);
      } else {
        failed++;
        console.log(`  ! ${symbol}: no profile data returned`);
      }
    } catch (err) {
      failed++;
      console.error(`  ! ${symbol}: ${errorText(err)}`);
    }
  }

  console.log(
    `Fetched ${fetched}, skipped ${skipped} (already cached), ${failed} failed` +
      (budgetExhausted > 0 ? `, ${budgetExhausted} skipped (today's FMP budget exhausted - rerun tomorrow)` : "") +
      "."
  );
}

interface ProfileListOpts extends ProfileCommonOpts {
  sector?: string;
}

function cmdProfileList(opts: ProfileListOpts): void {
  let profiles = listCachedProfiles(opts.cacheDir);
  if (opts.sector) {
    profiles = profiles.filter((p) => (p.sector ?? "").toLowerCase() === opts.sector!.toLowerCase());
  }
  if (profiles.length === 0) {
    console.log("No cached profiles.");
    return;
  }
  profiles.sort((a, b) => (a.sector ?? "").localeCompare(b.sector ?? "") || a.symbol.localeCompare(b.symbol));
  for (const p of profiles) {
    console.log(`${(p.sector ?? "-").padEnd(24)} ${(p.industry ?? "-").padEnd(28)} ${p.symbol}`);
  }
}

interface ProfileShowOpts extends ProfileCommonOpts {
  symbol: string;
}

function cmdProfileShow(opts: ProfileShowOpts): void {
  const profile = loadCachedProfile(opts.cacheDir, opts.symbol.toUpperCase());
  if (!profile) {
    console.log(`No cached profile for ${opts.symbol}.`);
    return;
  }
  console.log(`${profile.symbol} - ${profile.companyName ?? "?"}`);
  console.log(`Sector:   ${profile.sector ?? "-"}`);
  console.log(`Industry: ${profile.industry ?? "-"}`);
  console.log(`\n${profile.description ?? "(no description)"}`);
}

interface HoldingsCoverOpts extends CommonOpts {
  holdingsFile: string;
  alertsFile: string;
  revisitsFile: string;
  config: string;
  dryRun?: boolean;
}

/**
 * First moves (or adds) the price alert of every symbol with a lot bought since
 * the last run to 10% above that lot's price (src/holdings/purchaseAlert.ts).
 * Then creates a starting alert for every held position still without one, at
 * 10% above basis or the current price, whichever is higher.
 */
async function cmdHoldingsCover(opts: HoldingsCoverOpts): Promise<void> {
  const store = loadHoldingsStore(opts.holdingsFile);
  // No beta lookup needed: the level is a flat 10% off whichever reference is
  // higher, so nothing here is volatility-scaled.
  const ignored = ignoredSymbols(loadTuningConfig(opts.config));

  const held = [...new Set(store.lots.map((l) => l.symbol))].sort();
  const skippedIgnored = held.filter((s) => isIgnored(s, ignored));

  // New lots first (src/holdings/purchaseAlert.ts): a purchase sets its own
  // level, so a fresh buy is no longer a candidate for the sweep below.
  const pending = store.pendingPurchases ?? [];
  if (pending.length > 0) {
    if (opts.dryRun) {
      const alerts = loadAlerts(opts.alertsFile);
      for (const p of pending) {
        const level = purchaseLevel(p.price);
        const target = purchaseTarget(alerts, p.symbol, level);
        console.log(
          `  ${p.symbol}: purchase at ${p.price} would ${target === null ? "add an alert" : `move alert ${target.id} (${describeAlertCondition(target)})`} at ${level}`
        );
      }
    } else {
      for (const o of await applyPendingPurchases(opts.holdingsFile, opts.alertsFile, buildMarketData(opts), ignored)) {
        console.log(`  ${describePendingOutcome(o)}`);
        appendAutoChanges(purchaseAutoChanges(o));
        // Moving the alert is acting on the symbol, like the same edit from the page.
        const closure = o.status === "applied" ? purchaseClosure(o.result) : null;
        if (closure !== null) {
          printClosed(closeRevisitsForSymbol(opts.revisitsFile, o.symbol, closure));
        }
      }
    }
  }

  // A dry run wrote no purchase alert, so leave those symbols out rather than plan them twice.
  const planned = new Set(opts.dryRun ? pending.map((p) => p.symbol.toUpperCase()) : []);
  const candidates = coverCandidates(loadHoldingsStore(opts.holdingsFile), loadAlerts(opts.alertsFile), ignored).filter(
    (s) => !planned.has(s.toUpperCase())
  );
  if (candidates.length === 0) {
    console.log(
      `All ${held.length} held symbol(s) already have a live alert` +
        (planned.size > 0 ? `, would get one from a purchase` : "") +
        (skippedIgnored.length > 0 ? ` or are on the ignore list (${skippedIgnored.join(", ")})` : "") +
        "."
    );
    return;
  }

  const market = buildMarketData(opts);
  const quotes = await market.getQuotes(candidates);

  let created = 0;
  let failed = 0;
  for (const symbol of candidates) {
    const info = computeBasis(store.lots, symbol);
    const quote = quotes.get(symbol);
    if (info === null || quote === undefined) {
      console.error(`  ! ${symbol}: no ${info === null ? "basis" : "quote"} available`);
      failed++;
      continue;
    }
    const { level, pctFromBasis } = coverLevel(info.blendedBasis, quote.lastPrice);

    console.log(
      `  ${symbol.padEnd(6)} basis ${info.blendedBasis.toFixed(2)} · price ${quote.lastPrice} ` +
        `(${pctFromBasis >= 0 ? "+" : ""}${pctFromBasis.toFixed(1)}% vs basis) → alert ${level}`
    );

    if (opts.dryRun) {
      created++;
      continue;
    }
    const result = await addAlert(opts.alertsFile, { kind: "static", symbol, level }, market);
    if (result.rejectedReason) {
      console.error(`  ! ${symbol}: ${result.rejectedReason}`);
      failed++;
      continue;
    }
    appendAutoChanges([
      newAutoChange({
        kind: "cover",
        symbol,
        alertId: result.added?.id ?? null,
        from: null,
        to: level,
        text: `Added a starting alert at ${level} for a held position that had none.`,
      }),
    ]);
    created++;
  }

  console.log(
    `\n${opts.dryRun ? "Would create" : "Created"} ${created} alert(s) for uncovered position(s)` +
      (failed > 0 ? `, ${failed} failed` : "") +
      (skippedIgnored.length > 0 ? `. Ignored: ${skippedIgnored.join(", ")}` : ".")
  );
}

interface HoldingsImportOpts extends CommonOpts {
  holdingsFile: string;
  csv: string[];
  purchaseDate?: string;
  replace?: boolean;
  dryRun?: boolean;
}

function cmdHoldingsImport(opts: HoldingsImportOpts): void {
  const plans: HoldingsImportPlan[] = [];
  for (const spec of opts.csv) {
    const eq = spec.indexOf("=");
    if (eq < 1) {
      console.error(`Bad --csv "${spec}" — expected account=path, e.g. roth=webull_roth.csv`);
      process.exit(1);
    }
    plans.push(parseWebullHoldings(spec.slice(eq + 1), spec.slice(0, eq)));
  }
  const plan = mergeImportPlans(plans);

  // The export has no purchase date, and the stagnant alert keys off it.
  // Local calendar date: an import run on a Mountain-time evening is still
  // "today" there, even though it's already tomorrow in UTC.
  const purchaseDate = opts.purchaseDate ?? localDateString();
  const store = loadHoldingsStore(opts.holdingsFile);
  if (opts.replace) {
    store.lots = [];
    store.alertState = [];
  }

  console.log(`Read ${plan.rowsRead} row(s) → ${plan.lots.length} lot(s), ${plan.skipped.length} skipped.\n`);

  let value = 0;
  for (const lot of plan.lots) {
    value += lot.marketValue;
    if (opts.dryRun) {
      console.log(
        `  ${lot.symbol.padEnd(6)} ${lot.account.padEnd(7)} ${String(lot.count).padStart(4)} @ ${lot.basisPerShare}` +
          `  (${lot.openPnlPct >= 0 ? "+" : ""}${lot.openPnlPct}%)`
      );
      continue;
    }
    store.lots.push({
      id: randomUUID().slice(0, 8),
      symbol: lot.symbol,
      count: lot.count,
      basisPerShare: lot.basisPerShare,
      purchaseDate,
      createdAt: new Date().toISOString(),
      account: lot.account,
      name: lot.name,
    });
  }

  if (!opts.dryRun) {
    saveHoldingsStore(opts.holdingsFile, store);
  }

  if (plan.warnings.length > 0) {
    console.log("\nWarnings:");
    for (const w of plan.warnings) {
      console.log(`  ~ ${w.symbol} (${w.account}): ${w.message}`);
    }
  }
  if (plan.skipped.length > 0) {
    console.log("\nNot imported:");
    for (const s of plan.skipped) {
      console.log(`  - ${s.symbol} (${s.account}): ${s.reason}`);
    }
  }

  console.log(
    `\n${opts.dryRun ? "Would import" : "Imported"} ${plan.lots.length} lot(s), $${value.toFixed(2)} market value` +
      `${opts.dryRun ? "" : ` → ${opts.holdingsFile}`}.`
  );
  if (opts.purchaseDate === undefined) {
    console.log(
      `Purchase date defaulted to ${purchaseDate} — the export carries none, so the "stagnant" ` +
        `alert (30d + under 2% profit) stays silent until then. Pass --purchase-date to backdate.`
    );
  }
}

interface WebullOpts {
  webullTokenPath: string;
}

/** The order path's switch and limits, for the page to decide what to offer. A bad setting reads as off. */
function ordersForPage(): { enabled: boolean; maxValue: number; maxPerDay: number; accounts: string[] | null } {
  try {
    const c = ordersConfig();
    return { enabled: c.enabled && c.totpSecret !== null && Boolean(process.env.ORDERS_QUEUE_URL), maxValue: c.maxValue, maxPerDay: c.maxPerDay, accounts: c.accounts === null ? null : [...c.accounts] };
  } catch {
    return { enabled: false, maxValue: 0, maxPerDay: 0, accounts: null };
  }
}

interface OrdersWatchOpts extends WebullOpts, CommonOpts {
  holdingsFile: string;
  opLog: string;
  config: string;
  siteDir: string;
  ordersState: string;
  ordersLog: string;
  heartbeat?: string;
  cacheDir: string;
  noCache?: boolean;
}

/** Prints a new authenticator secret to put in .env and in an authenticator app. Writes nothing. */
function cmdOrdersTotpSetup(): void {
  const secret = newTotpSecret();
  console.log("A new authenticator secret for orders. Nothing was saved.\n");
  console.log("1. Scan this with an authenticator app (Google Authenticator, 1Password, ...):\n");
  // Half-block characters, two QR rows per line, with the quiet zone the
  // scanners need. Dark text on a light terminal can scan inverted; most apps cope.
  console.log(renderUnicodeCompact(otpauthUri(secret), { border: 2 }));
  console.log(`\n   or type the key in by hand:\n     ${secret}`);
  console.log(`2. Put it in .env on the machine that runs the order watcher:\n     ORDERS_TOTP_SECRET=${secret}`);
  console.log("3. Restart the watcher. Every order from the page then asks for the app's current 6-digit code.");
  console.log("\nKeep it out of anything shared: whoever has it and the ops token can place orders.");
}

/** The order watcher: see src/orders/watch.ts. */
async function cmdOrdersWatch(opts: OrdersWatchOpts): Promise<void> {
  const queueUrl = process.env.ORDERS_QUEUE_URL?.trim();
  if (!queueUrl) {
    console.error("ORDERS_QUEUE_URL is not set in .env (the stack's OrdersQueueUrl output), so there is nothing to watch.");
    process.exit(1);
  }
  let config;
  let mapping;
  try {
    config = ordersConfig();
    mapping = parseAccountMap(process.env.WEBULL_ACCOUNTS);
  } catch (err) {
    console.error(errorText(err));
    process.exit(1);
  }
  const region = process.env.AWS_REGION ?? "us-east-1";
  const bucket = process.env.S3_BUCKET?.trim();
  const market = lazyMarketData(opts);
  const opsToken = process.env.OPS_TOKEN ?? "";
  const ctx: WatchContext = {
    order: {
      client: webullClient(opts),
      accountIds: new Map(mapping.map((m) => [m.label, m.accountId])),
      holdingsFile: opts.holdingsFile,
      config,
      stateFile: opts.ordersState,
      cashEquivalents: cashEquivalentSymbols(loadTuningConfig(opts.config)),
      quote: async (symbol) => {
        try {
          return (await market.getQuotes([symbol])).get(symbol)?.lastPrice ?? null;
        } catch {
          return null;
        }
      },
      // Throws, so an expired login reaches the refusal as that, not as "no ask".
      bidAsk: async (symbol) => {
        const q = (await market.getQuotes([symbol])).get(symbol);
        return q?.bid !== undefined && q.ask !== undefined ? { bid: q.bid, ask: q.ask } : null;
      },
      // Schwab's calendar, cached per day: a half day's regular session ends at 13:00.
      marketSession: async (now) => sessionAt(await getMarketHoursCached(opts, marketDate(now)), now),
      now: () => new Date(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    },
    queue: sqsOpsQueue(queueUrl, region),
    opLogFile: opts.opLog,
    ordersLogFile: opts.ordersLog,
    siteDir: opts.siteDir,
    vaultToken: opsToken.length >= 32 ? opsToken : null,
    upload: bucket ? s3Uploader(bucket, region, process.env.S3_PREFIX ?? "") : async () => undefined,
    log: (line) => console.log(line),
    ...(opts.heartbeat !== undefined ? { heartbeatFile: opts.heartbeat } : {}),
    // The ticket's quote. Like bidAsk, and unlike quote, it throws, so a dead Schwab
    // login reads as "couldn't read" rather than "no quote for this symbol".
    snapshot: async (symbol) => {
      const q = (await market.getQuotes([symbol])).get(symbol);
      if (q === undefined) return null;
      const now = new Date();
      let session: Session | null = null;
      try {
        session = sessionAt(await getMarketHoursCached(opts, marketDate(now)), now);
      } catch {
        /* hours unknown: the page shows the quote without a session */
      }
      return {
        last: q.lastPrice,
        ...(q.bid !== undefined ? { bid: q.bid } : {}),
        ...(q.ask !== undefined ? { ask: q.ask } : {}),
        ...(q.tradeTime !== undefined ? { tradeTime: q.tradeTime } : {}),
        session,
      };
    },
    quotes: [],
  };
  console.log(
    `orders watch: ${config.enabled ? "orders ON" : "orders OFF (WEBULL_ORDERS)"}, ` +
      `${config.totpSecret ? "authenticator set" : "NO authenticator (ORDERS_TOTP_SECRET)"}, ` +
      `limit ${config.maxValue} a buy, ${config.maxPerDay} a day, accounts ${config.accounts ? [...config.accounts].join(",") : mapping.map((m) => m.label).join(",")}`
  );
  await watchOrders(ctx);
}

const MISSING_WEBULL_CREDENTIALS =
  "Missing Webull credentials. Set WEBULL_APP_KEY / WEBULL_APP_SECRET in .env (see docs/WEBULL_SYNC_PLAN.md).";

/**
 * The client, or exit 1 with the one message. The sandbox needs no token
 * (Webull: test tokens are valid by default), so none is sent there.
 */
function webullClient(opts: WebullOpts): WebullClient {
  const appKey = process.env.WEBULL_APP_KEY?.trim();
  const appSecret = process.env.WEBULL_APP_SECRET?.trim();
  if (!appKey || !appSecret) {
    console.error(MISSING_WEBULL_CREDENTIALS);
    process.exit(1);
  }
  const raw = (process.env.WEBULL_ENVIRONMENT ?? "production").trim();
  if (raw !== "production" && raw !== "sandbox") {
    console.error(`WEBULL_ENVIRONMENT must be production or sandbox, not "${raw}".`);
    process.exit(1);
  }
  const environment: WebullEnvironment = raw;
  return new WebullClient({ appKey, appSecret, environment, ...(environment === "production" ? { tokenPath: opts.webullTokenPath } : {}) });
}

/** Prints a Webull failure the way the commands share, and exits 1. */
function exitOnWebullError(err: unknown): never {
  if (err instanceof WebullAuthError || err instanceof WebullError) {
    console.error(err.message);
  } else {
    console.error(errorText(err));
  }
  process.exit(1);
}

async function cmdWebullLogin(opts: WebullOpts): Promise<void> {
  const client = webullClient(opts);
  try {
    const token = await client.login(() => {
      console.log("Webull wants this login approved, and sends a code for it.");
      console.log("Enter it in the Webull app within 5 minutes: Menu → Messages → OpenAPI Notifications → Check Now.");
      console.log("Waiting for it to be verified...");
    });
    const expires = Number.isFinite(token.expiresAt) && token.expiresAt > 0 ? `, expires ${new Date(token.expiresAt).toISOString()}` : "";
    console.log(`Webull token verified (${token.status}${expires}). Saved to ${opts.webullTokenPath}.`);
    console.log("It stays valid while it is used at least once every 15 days.");
  } catch (err) {
    exitOnWebullError(err);
  }
}

/** Lists the accounts the key can see, with the ids WEBULL_ACCOUNTS needs. */
async function cmdWebullAccounts(opts: WebullOpts): Promise<void> {
  const client = webullClient(opts);
  let mapped: { label: string; accountId: string }[] = [];
  try {
    mapped = parseAccountMap(process.env.WEBULL_ACCOUNTS);
  } catch (err) {
    console.error(errorText(err));
  }
  try {
    const accounts = await client.accounts();
    if (accounts.length === 0) {
      console.log("Webull returned no accounts for this key.");
      return;
    }
    for (const a of accounts) {
      const label = mapped.find((m) => m.accountId === a.accountId)?.label;
      console.log(`  ${a.accountId}  ${a.accountType.padEnd(6)} ${a.label}${label ? `  → ${label}` : ""}`);
    }
    if (mapped.length === 0) {
      console.log("\nMap them to lot labels with WEBULL_ACCOUNTS in .env, e.g. WEBULL_ACCOUNTS=margin=<id>,roth=<id>");
    }
    for (const m of mapped) {
      if (!accounts.some((a) => a.accountId === m.accountId)) {
        console.log(`\n! WEBULL_ACCOUNTS maps ${m.label} to ${m.accountId}, which this key can't see.`);
      }
    }
  } catch (err) {
    exitOnWebullError(err);
  }
}

interface HoldingsSyncOpts extends WebullOpts, CommonOpts {
  holdingsFile: string;
  alertsFile: string;
  revisitsFile: string;
  config: string;
  orderCacheDir: string;
  historyFrom?: string;
  fullHistory?: boolean;
  dryRun?: boolean;
}

/**
 * BIL's price from Schwab when no account holds any, so the page can still
 * offer Move to BIL. Best effort: no Schwab set up, an expired login or a
 * failed quote all give null, and the sync falls back to the last price stored.
 */
async function quoteUnheldCashEquivalent(opts: CommonOpts, snapshots: WebullAccountSnapshot[], cashEquivalents: string[]): Promise<number | null> {
  const symbol = cashEquivalents[0];
  const set = new Set(cashEquivalents);
  if (symbol === undefined || schwabCredentials(opts) === null) {
    return null;
  }
  if (snapshots.some((s) => s.positions.some((p) => set.has(p.symbol) && p.quantity > 0 && p.lastPrice > 0))) {
    return null;
  }
  try {
    const price = (await buildMarketData(opts).getQuotes([symbol])).get(symbol)?.lastPrice ?? null;
    return price !== null && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/**
 * Reads every mapped Webull account and brings the webull holdings in line
 * (docs/WEBULL_SYNC_PLAN.md). Runs in the scheduled script after `ops pull`,
 * so it exits 0, saying so, when Webull isn't set up yet: a run without a key
 * is normal, not a failure. A Webull failure is recorded in the store, so the
 * page says it, and still exits 0 for the same reason a Schwab one doesn't stop
 * the publish; the run log has the detail.
 */
async function cmdHoldingsSync(opts: HoldingsSyncOpts): Promise<void> {
  let mapping: { label: string; accountId: string }[];
  let lowCash: Map<string, number>;
  try {
    mapping = parseAccountMap(process.env.WEBULL_ACCOUNTS);
    lowCash = parseLowCash(process.env.WEBULL_LOW_CASH);
  } catch (err) {
    console.error(errorText(err));
    process.exit(1);
  }
  if (!process.env.WEBULL_APP_KEY?.trim() || !process.env.WEBULL_APP_SECRET?.trim() || mapping.length === 0) {
    console.log("Webull sync not configured (WEBULL_APP_KEY, WEBULL_APP_SECRET, WEBULL_ACCOUNTS); nothing to do.");
    return;
  }
  const fullFrom = opts.historyFrom !== undefined ? `${opts.historyFrom}T00:00:00.000Z` : WEBULL_HISTORY_START;
  if (Number.isNaN(Date.parse(fullFrom))) {
    console.error(`Bad --history-from "${opts.historyFrom}": expected YYYY-MM-DD.`);
    process.exit(1);
  }
  const client = webullClient(opts);
  const config = loadTuningConfig(opts.config);
  const cashEquivalents = cashEquivalentSymbols(config);
  const now = new Date();
  const snapshots: WebullAccountSnapshot[] = [];
  const caches: { path: string; cache: OrderCache }[] = [];
  try {
    const accounts = await client.accounts();
    for (const { label, accountId } of mapping) {
      const account = accounts.find((a) => a.accountId === accountId);
      if (account === undefined) {
        throw new WebullError(`WEBULL_ACCOUNTS maps ${label} to an account this key can't see. Run \`equity-watch webull accounts\`.`, 0);
      }
      // Positions and open orders before the history, so the history holds
      // every fill they reflect (see WebullAccountSnapshot.positionsAt).
      const balance = await client.balance(accountId);
      const positionsAt = new Date().toISOString();
      const positions = await client.positions(accountId);
      const openOrders = await client.openOrders(accountId);
      const path = orderCachePath(opts.orderCacheDir, label);
      const cached = opts.fullHistory ? null : loadOrderCache(path);
      const start = nextReadStart(cached, fullFrom);
      const end = new Date().toISOString();
      const cache = mergeOrders(cached, await client.orderHistory(accountId, start, end), start, end);
      caches.push({ path, cache });
      snapshots.push({
        label,
        accountId,
        accountType: account.accountType,
        balance,
        positions,
        openOrders,
        orders: cache.orders,
        historyFrom: cache.readFrom,
        positionsAt,
      });
    }
  } catch (err) {
    const message = err instanceof WebullAuthError || err instanceof WebullError ? err.message : errorText(err);
    console.error(`Webull sync failed: ${message}`);
    if (!opts.dryRun) {
      const store = loadHoldingsStore(opts.holdingsFile);
      // The first failure's time: restamped every run, the page would always say
      // "a few minutes ago", and every run would publish.
      const since = store.webull?.problem?.at ?? now.toISOString();
      store.webull = { ...(store.webull ?? { readAt: "", accounts: [] }), problem: { at: since, message, login: err instanceof WebullAuthError } };
      saveHoldingsStore(opts.holdingsFile, store);
    }
    return;
  }

  // Saved even on a dry run: it is Webull's history, not a change to the record,
  // and without it every dry run re-reads every order since 2018 (minutes, at
  // Webull's rate limit). Booking by order id makes a re-read harmless anyway.
  for (const { path, cache } of caches) {
    saveOrderCache(path, cache);
  }

  const store = loadHoldingsStore(opts.holdingsFile);
  const cashEquivalentPrice = await quoteUnheldCashEquivalent(opts, snapshots, cashEquivalents);
  const plan = planWebullSync(store, snapshots, { cashEquivalents: new Set(cashEquivalents), today: localDateString(now), lowCash, cashEquivalentPrice });
  if (opts.dryRun) {
    console.log(`Dry run against Webull (${client.host}): nothing is written.\n`);
    for (const line of renderSyncPlan(plan, cashEquivalents)) {
      console.log(line);
    }
    return;
  }

  const result = applySyncPlan(store, plan, now);
  const withAtr = await fillStopSaleAtrs(opts, store);
  saveHoldingsStore(opts.holdingsFile, store);

  const cashName = cashEquivalents.length > 0 ? cashEquivalents.join("+") : "cash equivalents";
  for (const a of result.applied) {
    console.log(`  ${a.account} ${a.symbol}: ${describeChange(a.change)}`);
  }
  for (const r of result.refused) {
    console.log(`  ! ${r.account} ${r.symbol}: ${r.message}`);
  }
  for (const c of result.cashChanges) {
    console.log(`  ! ${describeCashStatus(c.label, c.to, c.cash, cashName)}`);
  }
  for (const s of withAtr) {
    console.log(`  ${s.symbol}: recorded ATR ${s.stopHit!.atr} on its stop sale of ${s.soldOn}.`);
  }
  // A buy or sale made in the Webull app closes the symbol's open entries, as
  // the page's own lot changes do. Before the stop-outs, which queue new ones.
  for (const [symbol, closure] of syncClosures(result.applied)) {
    for (const id of closeRevisitsForSymbol(opts.revisitsFile, symbol, closure, now)) {
      console.log(`  ${symbol}: revisit ${id} marked applied.`);
    }
  }
  const soldBy = new Set(result.applied.flatMap((a) => (a.change.type === "sell" ? [a.change.orderId] : [])));
  const stopOuts = queueStopOuts(
    opts.revisitsFile,
    loadAlerts(opts.alertsFile),
    (store.sales ?? []).filter((s) => s.orderId !== undefined && soldBy.has(s.orderId))
  );
  for (const e of stopOuts) {
    console.log(`  ${e.symbol}: stopped out; queued to look at its alerts (revisit ${e.id}).`);
  }
  const unmatched = store.webull?.accounts.reduce((n, a) => n + a.unmatched.filter((u) => !u.ignored).length, 0) ?? 0;
  const flagged = store.webull?.accounts.reduce((n, a) => n + a.flags.length, 0) ?? 0;
  console.log(
    `Webull sync: ${result.applied.length} change(s) applied` +
      `${unmatched > 0 ? `, ${unmatched} unmatched position(s) to adopt or ignore` : ""}` +
      `${flagged > 0 ? `, ${flagged} flagged` : ""}.`
  );
}

interface DashboardOpts extends AlertCommonOpts {
  holdingsFile: string;
  spreadStopsFile: string;
  config: string;
  out?: string;
  limit?: number;
  withinPct?: number;
  windowDays?: number;
  approaching?: boolean;
  quiet?: boolean;
  site?: string;
  publish?: boolean;
  skipUnchanged?: boolean;
  maxStaleMinutes: number;
  profileCacheDir: string;
  /** When the scheduler says the next check runs; shown on the page. */
  nextCheck?: string;
}

const PUBLISH_STATE_PATH = join(".cache", "web_publish.json");
const OPS_PULL_STATE_PATH = join(".cache", "ops_pull.json");

function loadOpsPullState(): OpsPullState | null {
  return existsSync(OPS_PULL_STATE_PATH) ? (JSON.parse(readFileSync(OPS_PULL_STATE_PATH, "utf-8")) as OpsPullState) : null;
}

/**
 * `--next-check`, as the scheduler reports it. Bad input is a warning rather
 * than a failure: the page falls back to the measured cadence, and a publish
 * must not die over a cosmetic field.
 */
function parseNextCheck(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === "") {
    return null;
  }
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) {
    console.error(`  ! ignoring --next-check "${raw}": not a date.`);
    return null;
  }
  return at.toISOString();
}

function loadPublishState(): PublishState | null {
  return existsSync(PUBLISH_STATE_PATH) ? (JSON.parse(readFileSync(PUBLISH_STATE_PATH, "utf-8")) as PublishState) : null;
}

async function cmdDashboard(opts: DashboardOpts): Promise<void> {
  const alerts = loadAlerts(opts.alertsFile);
  const spreadStops = loadSpreadStops(opts.spreadStopsFile);
  const revisits = loadRevisits(opts.revisitsFile);
  const holdings = loadHoldingsStore(opts.holdingsFile);
  const config = loadTuningConfig(opts.config);
  const ignored = ignoredSymbols(config);
  const siteDir = opts.site ?? (opts.publish ? "site" : undefined);
  // ops: whether the page offers editing. The queue URL being configured here
  // is the best available sign that the stack was deployed with EnableOps.
  // Holdings reach an unlocked page only encrypted under the ops token
  // (src/web/vault.ts), so the vault needs both.
  const opsToken = process.env.OPS_TOKEN ?? "";
  const vaultToken = process.env.OPS_QUEUE_URL && opsToken.length >= 32 ? opsToken : null;
  const spreadBookUrl = process.env.SPREAD_BOOK_URL?.trim().replace(/\/+$/, "");
  const siteOptions = {
    holdings: config?.web?.holdings === true,
    ops: Boolean(process.env.OPS_QUEUE_URL),
    vault: vaultToken !== null,
    ...(spreadBookUrl && /^https:\/\//.test(spreadBookUrl) ? { spreadBookUrl } : {}),
  };
  // What the page needs to reason about changes it queued: the results of ops
  // already applied, the drain watermark, and how often drains actually happen.
  const opsPullState = loadOpsPullState();
  const ops: OpsPublishState = {
    results: recentOpResults(loadOpLog(DEFAULT_OP_LOG)),
    processedThrough: opsPullState?.processedThrough ?? null,
    intervalMinutes: drainIntervalMinutes(opsPullState),
    nextCheckAt: parseNextCheck(opts.nextCheck),
    maxStaleMinutes: opts.publish && opts.skipUnchanged ? opts.maxStaleMinutes : null,
    // Read from the marker rather than from this command's own quote attempt:
    // the failure usually happened in `ops pull` or `alert check` earlier in
    // the run, and this build may legitimately fetch no quotes at all.
    authExpiredSince: readAuthState(opts.tokenPath).expiredSince,
  };
  // Read once: the same cache supplies the chart prefix and the company name.
  const cachedProfiles = listCachedProfiles(opts.profileCacheDir);
  // Chart links need each symbol's exchange; a bare symbol can open a foreign listing.
  const exchanges = knownExchanges(opts.profileCacheDir, cachedProfiles);
  const unlisted = new Set(alerts.filter((a) => a.status === "live" && !exchanges.has(a.symbol)).map((a) => a.symbol));
  if (unlisted.size > 0 && !opts.quiet) {
    console.log(`${unlisted.size} symbols have no cached exchange, so their chart links are unprefixed. Run: profile fetch --all-known`);
  }

  const heldSymbols = heldSymbolsOf(holdings);
  const heldList = [...new Set(holdings.lots.map((l) => l.symbol))];
  const betas = await heldBetas(opts, heldList);
  const firstPurchase = new Map<string, string>();
  for (const lot of holdings.lots) {
    const seen = firstPurchase.get(lot.symbol);
    if (seen === undefined || lot.purchaseDate < seen) {
      firstPurchase.set(lot.symbol, lot.purchaseDate);
    }
  }
  const daily = await heldDailyStats(opts, firstPurchase, new Date());
  // Read, never fetched here: `alert check` keeps the file current.
  const alertAtrs = currentAtrs(loadAtrStore(), marketDate(new Date()));

  const build = (quotes: Map<string, Quote>) =>
    buildDashboard({
      alerts,
      revisits,
      holdings,
      quotes,
      now: new Date(),
      limit: opts.limit,
      approachingWithinPct: opts.withinPct,
      windowDays: opts.windowDays,
      ignoredSymbols: ignored,
      queueSettings: queueSettings(config),
      // Always on for the site, which renders it as a collapsed section, and
      // off by default in the terminal, where `--approaching` opts in. On a
      // 500-alert book a hundred names sit within a few percent of firing at
      // any moment: that is a wall of text to print and a fold to open.
      //
      // Safe for --skip-unchanged only because `approaching` and
      // `approachingTotal` are both in VOLATILE_KEYS. List *membership* moves
      // with the quote, so without them a quote-less build and a real one
      // would fingerprint differently and every run would publish.
      includeApproaching: opts.approaching || siteDir !== undefined,
      exchanges,
      profiles: companyInfoFromProfiles(cachedProfiles),
      betas,
      daily,
      spreadStops,
    });

  // The fingerprint ignores price-derived fields, so it can be taken from a
  // quote-less build: a run with nothing new exits here without spending a
  // single quote request, which is what makes a tight cron interval affordable.
  // Recent automatic changes, for the Log view. Read once, so both fingerprints see the same list.
  const autoLog = recentAutoChanges(loadAutoChanges(), new Date());

  if (opts.publish && opts.skipUnchanged) {
    const quoteless = build(new Map());
    const fingerprint = siteFingerprint(
      siteDocument(quoteless, siteOptions, ops),
      buildAlertRows(alerts, new Map(), ignored, exchanges, heldSymbols, alertAtrs),
      vaultToken === null ? null : vaultContents(quoteless, holdings, spreadStops, ordersForPage()),
      autoLog
    );
    const decision = shouldPublish(loadPublishState(), fingerprint, new Date(), opts.maxStaleMinutes, ops.nextCheckAt);
    if (!decision.publish) {
      console.log(`Skipped publish: ${decision.reason}.`);
      return;
    }
    console.log(`Publishing: ${decision.reason}.`);
  }

  // One quote request covers every live alert plus every position.
  const symbols = [
    ...new Set([
      ...alerts.filter((a) => a.status === "live").map((a) => a.symbol),
      ...holdings.lots.map((l) => l.symbol),
      ...spreadStops.stops.filter((s) => s.status === "live").map((s) => s.symbol),
    ]),
  ];
  let quotes = new Map<string, Quote>();
  if (symbols.length > 0) {
    try {
      quotes = await buildMarketData(opts).getQuotes(symbols);
      // Takes effect at the next build: this one's prefixes were read above, and
      // the quote-less fingerprint build has to see the same ones.
      recordListings(opts.profileCacheDir, quotes);
    } catch (err) {
      console.error(`  ! quote fetch failed (${errorText(err)}); rendering without live prices.`);
    }
  }

  const dashboard = build(quotes);

  // A site run can happen every couple of minutes; a timestamped report per
  // run would bury reports/. Only write one there when asked to.
  if (siteDir === undefined || opts.out !== undefined) {
    const outPath = opts.out ?? defaultReportPath("dashboard", new Date(), "json");
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(dashboard, null, 2));
    console.log(`Wrote ${outPath}`);
  }

  if (!opts.quiet) {
    console.log(renderDashboard(dashboard));
    console.log("");
  }

  // Fingerprint what is actually published, so holdings changes don't trigger
  // a publish while the holdings section is off.
  const siteDashboard = siteDocument(dashboard, siteOptions, ops);
  const alertRows = buildAlertRows(alerts, quotes, ignored, exchanges, heldSymbols, alertAtrs);
  const vault = vaultToken === null ? null : vaultContents(dashboard, holdings, spreadStops, ordersForPage());
  if (siteDir !== undefined) {
    writeSite(siteDir, dashboard, siteOptions, alertRows, ops, vault === null ? null : sealVault(vault, vaultToken!), autoLog);
    console.log(`Wrote site to ${siteDir}/${siteOptions.holdings ? "" : " (holdings excluded; set web.holdings in the config to include)"}`);
  }

  if (opts.publish && siteDir !== undefined) {
    const plan = await publishSite({ localDir: siteDir });
    console.log(`Published: ${plan.upload.length} uploaded, ${plan.remove.length} deleted, ${plan.unchanged} unchanged.`);
    mkdirSync(dirname(PUBLISH_STATE_PATH), { recursive: true });
    const state: PublishState = { fingerprint: siteFingerprint(siteDashboard, alertRows, vault, autoLog), publishedAt: siteDashboard.generatedAt };
    writeFileSync(PUBLISH_STATE_PATH, JSON.stringify(state, null, 2));
  }
}

interface OpsCommonOpts extends AlertCommonOpts {
  opLog: string;
  holdingsFile: string;
  /** For caching a newly-seen symbol's profile as its op is applied (profileFiller). */
  fmpApiKey?: string;
  profileCacheDir: string;
  /** A queued revisit.relevel fetches daily bars, and holdings.cover needs ignoreSymbols. */
  cacheDir: string;
  noCache?: boolean;
  config: string;
}

interface OpsApplyOpts extends OpsCommonOpts {
  file: string;
}

interface OpsPullOpts extends OpsCommonOpts {
  wait: number;
  /** Undefined means no limit: drain until the queue is empty. */
  max?: number;
}

/**
 * Caches one symbol's company profile if it isn't cached already, for the
 * TradingView exchange prefix its chart links need.
 *
 * Wired into the ops drain, where a symbol enters the stores for the first
 * time. Before this, a symbol added from the dashboard had no profile until
 * someone remembered to run `profile fetch --all-known`, and until then its
 * chart link opened whatever TradingView ranks first for the bare ticker.
 *
 * Returns undefined when FMP isn't configured, so the drain has no new
 * requirement: `ops pull` still runs with no FMP key at all. Everything it does
 * is best-effort, and `applyOp` swallows what it throws - the op has already
 * been applied and logged by then, and a chart link is not worth stopping a
 * drain over.
 */
function profileFiller(opts: { fmpApiKey?: string; profileCacheDir: string }): ((symbol: string) => Promise<void>) | undefined {
  const apiKey = opts.fmpApiKey ?? process.env.FMP_API_KEY;
  if (!apiKey) {
    return undefined;
  }
  let provider: FmpProvider | null = null;
  // The same cross-run budget `profile fetch` spends from, so a burst of adds
  // can't quietly eat the 250/day free tier out from under it.
  const budget = new DailyBudget(join(opts.profileCacheDir, "_budget.json"), FMP_FREE_DAILY_LIMIT);
  return async (symbol: string) => {
    const upper = symbol.toUpperCase();
    if (!profileNeedsFetch(loadCachedProfile(opts.profileCacheDir, upper), false)) {
      return;
    }
    if (!budget.consume()) {
      console.log(`  (no FMP budget left today to look up ${upper}'s exchange; chart links use the bare symbol until 'profile fetch' runs)`);
      return;
    }
    const profile = await (provider ??= new FmpProvider(apiKey)).getProfile(upper);
    if (profile === null) {
      return;
    }
    saveCachedProfile(opts.profileCacheDir, profile);
    console.log(`  cached ${upper} profile (${profile.exchange ?? "no exchange"}) for its chart link`);
  };
}

/**
 * Re-levels one queue entry for a queued `revisit.relevel`: fetch that
 * symbol's daily bars, then the same `relevelEntry` the batch pass runs.
 *
 * Returns undefined with no Schwab credentials, which `applyRelevel` turns
 * into a rejection rather than a silent skip — unlike `profileFiller`, whose
 * absence is merely a cosmetic loss. Everything is built lazily for the same
 * reason `lazyMarketData` is: a drain of removes and dismisses must still work
 * with no Schwab set up at all.
 */
function relevelFiller(opts: OpsCommonOpts): ((entry: RevisitEntry) => Promise<RelevelPatch>) | undefined {
  if (schwabCredentials(opts) === null) {
    return undefined;
  }
  let provider: PriceDataProvider | null = null;
  let getBeta: ((symbol: string) => Promise<number | null>) | null = null;
  return async (entry: RevisitEntry) => {
    const rawConfig = loadTuningConfig(opts.config);
    const params = await resolveParamsForSymbol(entry.symbol, rawConfig ?? {}, rawConfig !== null, (getBeta ??= buildBetaFetcher(opts)));
    // A volume-only entry bridges to nothing, so there is no date range to
    // fetch against - relevelEntry handles an empty array and scores it on
    // staleness and position alone.
    const bridged = revisitsToBreakoutAlerts([entry]);
    let bars: PriceBar[] = [];
    if (bridged.length > 0) {
      const { start, end } = calendarRangeForSymbol(bridged, params);
      // A drift proposes from the latest close, however long ago it was raised.
      bars = await (provider ??= buildSchwabProvider(opts)).getDailyBars(entry.symbol, start, entry.reason === "drift" ? new Date() : end);
    }
    const held = heldSymbolsOf(loadHoldingsStore(opts.holdingsFile));
    return relevelEntry(entry, bars, params, held, new Date(), queueSettings(rawConfig).proposeAtr);
  };
}

/** Builds the Schwab client on first use, so an op that needs no quote works without a login. */
function lazyMarketData(opts: CommonOpts): MarketData {
  let market: MarketData | null = null;
  const get = () => (market ??= buildMarketData(opts));
  return {
    getQuotes: (symbols) => get().getQuotes(symbols),
    getIntradayBars: (symbol, daysBack) => get().getIntradayBars(symbol, daysBack),
    getDailyBars: (symbol, start, end) => get().getDailyBars(symbol, start, end),
    getExtendedBars: (symbol, start, end) => get().getExtendedBars!(symbol, start, end),
  };
}

/**
 * Everything the worker needs to apply an op, built once so `ops pull` and
 * `ops apply` cannot drift. Both callbacks are optional by design: a drain of
 * removes, dismisses and holdings ops runs with no Schwab and no FMP at all.
 */
function applyContext(opts: OpsCommonOpts): ApplyContext {
  return {
    alertsFile: opts.alertsFile,
    holdingsFile: opts.holdingsFile,
    revisitsFile: opts.revisitsFile,
    opLogFile: opts.opLog,
    market: lazyMarketData(opts),
    ensureProfile: profileFiller(opts),
    relevel: relevelFiller(opts),
    ignored: ignoredSymbols(loadTuningConfig(opts.config)),
    queueSettings: queueSettings(loadTuningConfig(opts.config)),
  };
}

async function cmdOpsApply(opts: OpsApplyOpts): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(opts.file, "utf-8"));
  } catch (err) {
    console.error(`Couldn't read ${opts.file}: ${(err as Error).message}`);
    process.exit(1);
  }
  const parsed = parseOp(body);
  if (!parsed.ok) {
    console.error(`Invalid op: ${parsed.error}`);
    process.exit(1);
  }
  const { result, duplicate } = await applyOp(parsed.op, applyContext(opts));
  if (duplicate) {
    console.log(`Already applied at ${result.appliedAt}, so nothing changed. It was: ${result.message}`);
    return;
  }
  console.log(result.ok ? result.message : `Rejected: ${result.message}`);
  if (!result.ok) {
    process.exitCode = 1;
  }
}

/**
 * Proves the Schwab login works before the drain touches the queue.
 *
 * Applying an op is not the first irreversible step - receiving one is. An SQS
 * message handed out is invisible until it is deleted or released, so a drain
 * that discovers a dead login *after* receiving leaves the queue looking empty
 * to the next person who tries (2026-09-19: the retry printed "No queued ops"
 * with eight ops sitting right there).
 *
 * Refreshing the access token is the only honest check - the marker file only
 * knows about failures that already happened, so it would miss the first run
 * of every expiry. It costs nothing when the token is fresh, and when it is
 * stale it does the refresh the first quote would have done anyway.
 *
 * Returns null when the drain may proceed, or the reason it may not.
 */
async function schwabLoginBlocker(opts: CommonOpts): Promise<string | null> {
  // No Schwab set up at all is not a failure here: holdings ops, removes and
  // dismisses never need a quote, and this is the case lazyMarketData exists
  // for. Let the drain run and let any op that does need one fail on its own.
  const creds = schwabCredentials(opts);
  if (creds === null) {
    return null;
  }
  try {
    await new SchwabAuth(creds.appKey, creds.appSecret, opts.tokenPath).getAccessToken();
    return null;
  } catch (err) {
    if (err instanceof SchwabAuthError && err.expired) {
      return err.message;
    }
    // Anything else (Schwab down, no network) is transient and may not even
    // affect the ops queued. Let the drain try.
    return null;
  }
}

async function cmdOpsPull(opts: OpsPullOpts): Promise<void> {
  const queueUrl = process.env.OPS_QUEUE_URL;
  if (!queueUrl) {
    console.log("Ops disabled: OPS_QUEUE_URL is not set in .env.");
    return;
  }
  const queue = sqsOpsQueue(queueUrl, process.env.AWS_REGION ?? "us-east-1");
  const summary = await pullOps(
    queue,
    applyContext(opts),
    {
      max: opts.max ?? Number.POSITIVE_INFINITY,
      waitSeconds: opts.wait,
      log: (line) => console.log(line),
      preflight: () => schwabLoginBlocker(opts),
    }
  );
  if (summary.blocked !== null) {
    console.error(`Schwab login expired, so nothing was pulled: ${summary.blocked}`);
    console.error("The queue is untouched. Re-authorize with: node dist/cli.js schwab-login");
    process.exit(EXIT_SCHWAB_LOGIN_EXPIRED);
  }
  // A clean drain is a watermark: everything queued before it started has been
  // applied. The page retires pending rows older than this, so a burst bigger
  // than the published result list doesn't leave rows waiting forever.
  if (summary.error === null) {
    mkdirSync(dirname(OPS_PULL_STATE_PATH), { recursive: true });
    // The history of drains is what tells the page how long a pending change
    // has to wait; nothing else on the published site knows this schedule.
    writeFileSync(OPS_PULL_STATE_PATH, JSON.stringify(recordDrain(loadOpsPullState(), summary.startedAt)));
  }
  const total = summary.applied + summary.rejected + summary.duplicates + summary.malformed;
  if (total > 0) {
    console.log(
      `Ops: ${summary.applied} applied, ${summary.rejected} rejected, ${summary.duplicates} already applied, ${summary.malformed} malformed.`
    );
  } else if (summary.error === null) {
    console.log("No queued ops.");
  }
  if (summary.error !== null) {
    console.error(`Stopped at op ${summary.error}. It and any after it stay queued for the next run.`);
    // An add or a level edit needs a live quote to place the alert relative to
    // price, so those are the ops an expired login stops. Nothing is lost - the
    // queue keeps them - but say what to do rather than only what happened.
    if (readAuthState(opts.tokenPath).expiredSince !== null) {
      console.error("That was the Schwab login expiring. Re-authorize with: node dist/cli.js schwab-login");
      process.exit(EXIT_SCHWAB_LOGIN_EXPIRED);
    }
    process.exit(1);
  }
}

function buildProgram(): Command {
  const program = new Command("equity-watch");
  // Commander ignores surplus arguments by default, so `alert edit MELI 1960`
  // (before [level] existed) did nothing and said "Nothing to change". Must be
  // set before any .command() call: subcommands copy it when created.
  program.allowExcessArguments(false);
  // No root-level options: without positional options, commander would take
  // them away from subcommands that define the same flag (--alerts-file).
  program
    .argument("[symbol]", "Show the alerts on one ticker, e.g. 'equity-watch TSLA' (reads alerts.json here)")
    .action((symbol: string | undefined) => cmdShowSymbol(program, symbol));

  // Flags that recur across unrelated command groups, so they can't live in
  // one with*Common. Written once each: the loose copies had drifted into four
  // different descriptions of --config and three of --holdings-file.
  const DEFAULT_CONFIG_PATH = "analysis.config.json";
  /** Collects a repeatable flag into an array. */
  const repeatable = (val: string, prev: string[]): string[] => [...prev, val];
  // Spread into .option(...) rather than applied as a decorator, so each flag
  // keeps its place in the command's --help rather than jumping to the front.
  const HOLDINGS_FILE_OPTION = ["--holdings-file <path>", "Path to the holdings JSON store", "holdings.json"] as const;
  const SPREAD_STOPS_FILE_OPTION = ["--spread-stops-file <path>", "Path to the spread-stops JSON store (src/spreads/)", "spread-stops.json"] as const;
  const FMP_API_KEY_OPTION = ["--fmp-api-key <key>", "Financial Modeling Prep API key (or FMP_API_KEY in env/.env)"] as const;
  const PROFILE_CACHE_DIR_OPTION = [
    "--profile-cache-dir <path>",
    "Profile cache, which supplies each symbol's exchange for chart links",
    ".cache/profiles",
  ] as const;
  const NO_CACHE_OPTION = ["--no-cache", "Disable the on-disk bar cache"] as const;
  const CACHE_DIR_OPTION = ["--cache-dir <path>", "Directory for the on-disk bar cache", ".cache/bars"] as const;
  /** `--config`, with an optional note about what this command reads from it. */
  const configOption = (note?: string) =>
    ["--config <path>", `Per-ticker tuning config${note === undefined ? "" : ` (${note})`}`, DEFAULT_CONFIG_PATH] as const;

  const withCommon = (cmd: Command): Command =>
    cmd
      .option("--app-key <key>", "Schwab App Key (or SCHWAB_APP_KEY in env/.env)")
      .option("--app-secret <secret>", "Schwab App Secret (or SCHWAB_APP_SECRET in env/.env)")
      .option("--token-path <path>", "Where to cache Schwab OAuth tokens", join(homedir(), ".equity_watch", "schwab_tokens.json"));

  withCommon(program.command("schwab-login"))
    .description("One-time interactive Schwab OAuth login")
    .action((opts: CommonOpts) => cmdSchwabLogin(opts));

  const WEBULL_TOKEN_OPTION = [
    "--webull-token-path <path>",
    "Where to keep the Webull access token",
    join(homedir(), ".equity_watch", "webull_token.json"),
  ] as const;

  program
    .command("webull-login")
    .description("Create a Webull access token and, if Webull asks, wait for its code to be entered in the Webull app")
    .option(...WEBULL_TOKEN_OPTION)
    .action((opts: WebullOpts) => cmdWebullLogin(opts));

  const webullCmd = program.command("webull").description("Webull accounts (read-only; see docs/WEBULL_SYNC_PLAN.md)");
  webullCmd
    .command("accounts")
    .description("List the Webull accounts the key can see, with the ids WEBULL_ACCOUNTS maps to lot labels")
    .option(...WEBULL_TOKEN_OPTION)
    .action((opts: WebullOpts) => cmdWebullAccounts(opts));

  withCommon(program.command("beta [symbols...]"))
    .description(
      "Write Schwab's beta for each symbol as JSON (equity-watch/betas@1) for another program to read; " +
        "fetched fresh every run, never from .cache/beta"
    )
    .option("--symbols-file <path>", "Plain text, one symbol per line; blank lines and # comments ignored")
    .option("--out <path>", "Write the JSON here (atomically) instead of stdout")
    .action((symbols: string[], opts: BetaCmdOpts) => cmdBeta(symbols, opts));

  withCommon(program.command("analyze"))
    .description("Confirm breakouts for either a TradingView alerts CSV export or this engine's own revisit queue")
    .option("--csv <path>", "Path to a TradingView alerts CSV export")
    .option(
      "--from-alerts [path]",
      "Analyze every triggered alert on record in this engine's alerts.json instead of a CSV (default path: alerts.json)"
    )
    .option("--out <path>", "Output CSV path (default: reports/breakout_report_<timestamp>.csv)")
    .option("--symbol <symbol>", "Only analyze this symbol (repeatable)", repeatable, [] as string[])
    .option(...NO_CACHE_OPTION)
    .option(...CACHE_DIR_OPTION)
    .option("--history-dir <path>", "Directory for per-ticker historical alert/verdict JSON files", "history")
    .option(
      "--config <path>",
      "Per-ticker tuning config (default/overrides/beta-scaling); missing file just uses built-in defaults",
      DEFAULT_CONFIG_PATH
    )
    .option("--baseline-days <n>", "Overrides analysis.config.json and beta-scaling for this run", (v) => parseInt(v, 10))
    .option("--volume-ratio-threshold <n>", "Overrides analysis.config.json and beta-scaling for this run", (v) => parseFloat(v))
    .option("--volume-trend-days <n>", "Overrides analysis.config.json and beta-scaling for this run", (v) => parseInt(v, 10))
    .option("--recent-high-lookback-days <n>", "Overrides analysis.config.json and beta-scaling for this run", (v) => parseInt(v, 10))
    .option("--recent-high-tolerance <n>", "Overrides analysis.config.json and beta-scaling for this run", (v) => parseFloat(v))
    .option("--hold-days <n>", "Overrides analysis.config.json and beta-scaling for this run", (v) => parseInt(v, 10))
    .action((opts: AnalyzeOpts) => cmdAnalyze(opts));

  const alertCmd = program.command("alert").description("Manage static/trailing price alerts");
  const withAlertCommon = (cmd: Command): Command =>
    withCommon(cmd)
      .option("--alerts-file <path>", "Path to the alerts JSON store", "alerts.json")
      .option("--revisits-file <path>", "Path to the revisit-queue JSON store", "revisits.json");

  withAlertCommon(alertCmd.command("add [symbol] [level]"))
    .description(
      "Add a static (--level), trailing (--trail-percent/--trail-amount with --direction), or standalone volume " +
        "(--volume-at-least alone) alert; a level's side is inferred vs. the live price. 'alert add GMED 80.5' is shorthand for --symbol GMED --level 80.5"
    )
    .option("--symbol <symbol>", "Ticker symbol (or give it as the first argument)")
    .option("--level <price>", "Static alert: fire when price crosses this level in --direction (default up)")
    .option("--trail-percent <n>", "Trailing alert: fire this percent off the low (--direction up) or high (down) since it was set")
    .option("--trail-amount <n>", "Trailing alert: trail distance as a dollar amount")
    .option(
      "--volume-at-least <shares>",
      "Absolute volume threshold, K/M/B accepted (e.g. 2.5M); standalone if no level or trail is given, otherwise ANDed onto that alert"
    )
    .option(
      "--volume-ratio <multiple>",
      "Volume threshold as a multiple of typical volume for the window (e.g. 1.5) — cannot go stale the way an absolute count does"
    )
    .option(
      "--volume-period <Nunit>",
      "Look at volume over a trailing window instead of the default 'so far today' (e.g. 30m, 2h, 1d, 45s). " +
        "Windows in s/m/h are read from 1-minute bars, of which only 10 days exist — give anything longer in days"
    )
    .option(
      "--ma <spec>",
      "Moving-average alert: sma|ema, period, @timeframe (1m 2m 5m 15m 1D 1W), e.g. sma200@1W or ema9@5m. Fires when price crosses it"
    )
    .option(
      "--touch [marginPct]",
      `With --ma: fire when price comes within this percent of the average instead (default ${DEFAULT_TOUCH_MARGIN_PCT})`
    )
    .option(
      "--direction <dir>",
      `With --level: which crossings fire, up|down|either (default ${DEFAULT_ALERT_DIRECTION}). ` +
        "Trailing: up (rise off the low) or down (fall off the high). With --ma (cross): up|down"
    )
    .option("--from <above|below>", "With --ma --touch: only fire when price approaches from this side")
    .action((symbol: string | undefined, level: string | undefined, opts: AlertAddOpts) => {
      if (symbol !== undefined && opts.symbol !== undefined) {
        console.error(`Give the symbol once: either "${symbol}" or --symbol ${opts.symbol}.`);
        process.exit(1);
      }
      if (level !== undefined && opts.level !== undefined) {
        console.error(`Give the level once: either "${level}" or --level ${opts.level}.`);
        process.exit(1);
      }
      const resolved = symbol ?? opts.symbol;
      if (resolved === undefined) {
        console.error("Specify the symbol: 'alert add GMED 80.5', or --symbol GMED with other options.");
        process.exit(1);
      }
      // Schwab keys quotes by upper-case symbol, so "gmed" would find no quote.
      return cmdAlertAdd({ ...opts, symbol: resolved.toUpperCase(), ...(level !== undefined ? { level } : {}) });
    });

  withAlertCommon(program.command("dashboard"))
    .description("One periodic JSON document: the revisit queue, what's close to firing, and holdings")
    .option("--out <path>", "Output JSON path (default: reports/dashboard_<timestamp>.json)")
    .option(...HOLDINGS_FILE_OPTION)
    .option(...SPREAD_STOPS_FILE_OPTION)
    .option("--limit <n>", "Max rows in the revisit queue (default: all) and the approaching list (default: 25)", (v) => parseInt(v, 10))
    .option("--approaching", "Include the list of alerts closest to firing (off by default)")
    .option("--within-pct <n>", "With --approaching: only list alerts within this percent of firing", (v) => parseFloat(v))
    .option("--window-days <n>", "How many days back the trigger count covers", (v) => parseInt(v, 10))
    .option("--quiet", "Write the file without printing the rendered view")
    .option(...configOption("supplies ignoreSymbols"))
    .option("--site <dir>", "Also write the static browser dashboard to this directory (skips the reports/ JSON unless --out is given)")
    .option("--publish", "Sync the site to S3 (S3_BUCKET/AWS_* in .env); implies --site site")
    .option(
      "--next-check <iso>",
      "When the next scheduled check runs, for the page to show. scripts/check-and-publish.ps1 reads it from Task Scheduler; " +
        "without it the page falls back to the cadence ops pull has measured"
    )
    .option("--skip-unchanged", "With --publish: do nothing, not even fetch quotes, unless something happened or prices are stale")
    .option("--max-stale-minutes <n>", "With --skip-unchanged: republish anyway once prices are this old", (v) => parseInt(v, 10), 30)
    .option(...PROFILE_CACHE_DIR_OPTION)
    .action((opts: DashboardOpts) => cmdDashboard(opts));

  withAlertCommon(alertCmd.command("seed"))
    .description("One-time migration of the TradingView CSV exports into this engine's alert store")
    .requiredOption("--list <path>", "TradingView alert-list export (Symbol, Description, Status, Last Triggered)")
    .option("--log <path>", "TradingView alert-log export (Symbol, Alert Date, Alert Time, Description)")
    .option("--dry-run", "Print the plan without writing any alerts")
    .option("--symbol <symbol>", "Only seed this symbol (repeatable)", repeatable, [] as string[])
    .option(...NO_CACHE_OPTION)
    .option(...CACHE_DIR_OPTION)
    .option(...configOption())
    .action((opts: AlertSeedOpts) => cmdAlertSeed(opts));

  withAlertCommon(alertCmd.command("list"))
    .description("List alerts (live only by default; alerts never disarm)")
    .option("--all", "Include triggered/cancelled alerts")
    .action((opts: AlertListOpts) => cmdAlertList(opts));

  withAlertCommon(alertCmd.command("migrate-directions"))
    .description(
      'One-time: set every static alert to direction "up" and fold the revisit queue\'s repeat crossings ' +
        "onto the fires they followed (backs both files up to .cache/backups/ first; safe to re-run)"
    )
    .option(...configOption("holdDays sets each symbol's window"))
    .action((opts: MigrateDirectionsOpts) => cmdAlertMigrateDirections(opts));

  withAlertCommon(alertCmd.command("remove <idOrSymbol>"))
    .description("Remove an alert by id, or by ticker when that ticker has a single live alert")
    .action((id: string, opts: AlertCommonOpts) => cmdAlertRemove(id, opts));

  withAlertCommon(alertCmd.command("edit <idOrSymbol> [level]"))
    .description(
      "Change an alert in place, keeping its id, watch start, and trigger history. " +
        "Name it by id, or by ticker when that ticker has a single live alert. " +
        "A bare [level] is shorthand for --level: 'alert edit MELI 1960'. " +
        "Only a moved --level needs a live quote; to change an alert's kind, remove it and add a new one"
    )
    .option("--level <price>", "Static: move the level (side and crossing baseline are re-seeded against the live price). Volume or trailing: add one, making it a static alert (keeping any volume condition)")
    .option("--clear-level", "Static or trailing with a volume condition: drop the price condition, leaving a volume-only alert")
    .option("--direction <dir>", "Static: up|down|either. Trailing: up|down (a change restarts it from the live price). Moving-average cross: up|down")
    .option("--trail-percent <n>", "Trailing: trail distance as a percent. On a static or volume alert, with --direction up|down, makes it trailing")
    .option("--trail-amount <n>", "Trailing: trail distance as a dollar amount. On a static or volume alert, with --direction, makes it trailing")
    .option("--volume-at-least <shares>", "Replace the volume condition with an absolute threshold, K/M/B accepted (e.g. 2.5M)")
    .option("--volume-ratio <multiple>", "Replace the volume condition with a multiple of typical volume")
    .option("--volume-period <Nunit>", "With --volume-at-least/--volume-ratio: a trailing window (e.g. 30m, 2h, 1d). Over 10 days, use days")
    .option("--clear-volume", "Static/trailing: remove the volume condition")
    .option("--ma <spec>", "Moving average: a different average, e.g. ema20@1D (restarts its evaluation)")
    .option("--touch <marginPct>", "Moving-average touch: the band, as a percent of the average")
    .option("--from <side>", "Moving-average touch: above|below|either")
    .action((id: string, level: string | undefined, opts: AlertEditOpts) => {
      if (level !== undefined && opts.level !== undefined) {
        console.error(`Give the level once: either "${level}" or --level ${opts.level}.`);
        process.exit(1);
      }
      return cmdAlertEdit(id, level === undefined ? opts : { ...opts, level });
    });

  const revisitCmd = alertCmd
    .command("revisit")
    .description("The queue of triggered alerts to revisit (alerts themselves never disarm)");

  withAlertCommon(revisitCmd.command("list"))
    .description("List revisit entries, highest priority first")
    .option("--status <status>", "open | applied | dismissed | all", "open")
    .option("--limit <n>", "Show only the top N", (v) => parseInt(v, 10))
    .option(...HOLDINGS_FILE_OPTION)
    .option(...configOption())
    .action((opts: RevisitListOpts) => cmdRevisitList(opts));

  withAlertCommon(revisitCmd.command("relevel"))
    .description("Fetch bars for open entries, propose new levels, and score the queue")
    .option("--symbol <symbol>", "Only re-level this symbol (repeatable)", repeatable, [] as string[])
    .option(...NO_CACHE_OPTION)
    .option(...CACHE_DIR_OPTION)
    .option(...HOLDINGS_FILE_OPTION)
    .option(...configOption())
    .action((opts: RevisitRelevelOpts) => cmdRevisitRelevel(opts));

  withAlertCommon(revisitCmd.command("apply <id>"))
    .description("Move the alert to the entry's suggested level and close the entry")
    .option("--level <price>", "Use this level instead of the entry's suggestion", (v) => parseFloat(v))
    .action((id: string, opts: RevisitApplyOpts) => cmdRevisitResolve(id, "applied", opts));

  withAlertCommon(revisitCmd.command("rules"))
    .description("Apply the queue rules now, on each symbol's last regular-session trade (alert check does this in the session)")
    .option(...configOption())
    .option(...HOLDINGS_FILE_OPTION)
    .action((opts: RevisitRulesOpts) => cmdRevisitRules(opts));

  withAlertCommon(revisitCmd.command("stop-outs"))
    .description("Queue the stop sales recorded on or after a date that aren't queued yet (holdings sync and the page's Sell queue new ones)")
    .requiredOption("--since <YYYY-MM-DD>", "Sales sold on or after this date")
    .option(...HOLDINGS_FILE_OPTION)
    .option("--dry-run", "Print what would be queued")
    .action((opts: RevisitStopOutsOpts) => cmdRevisitStopOuts(opts));

  withAlertCommon(revisitCmd.command("dismiss <id>"))
    .description("Close the entry without touching the alert. It may come back if price keeps going (see --days)")
    .option("--days <n>", "Trading days before it may come back, 1-90 (default from the config, 7)", (v) => parseInt(v, 10))
    .option(...configOption())
    .action((id: string, opts: RevisitApplyOpts) => cmdRevisitResolve(id, "dismissed", opts));

  withAlertCommon(alertCmd.command("check"))
    .description("Check all live alerts against live Schwab quotes (run this from cron every ~15 min)")
    .option("--regular-only", "Only poll during the regular session (default also polls pre/post market)")
    .option(...configOption("supplies ignoreSymbols"))
    .option("--ignore-hours", "Poll regardless of market hours")
    .option(...CACHE_DIR_OPTION)
    .option(...PROFILE_CACHE_DIR_OPTION)
    .option(...HOLDINGS_FILE_OPTION)
    .action((opts: AlertCheckOpts) => cmdAlertCheck(opts));

  const spreadsCmd = program.command("spreads").description("Stop alerts for option spreads, set by spread-book through the shared directory");
  const withSpreadsCommon = (cmd: Command): Command =>
    withCommon(cmd)
      .option(...SPREAD_STOPS_FILE_OPTION)
      .option("--file <path>", "spread-book's alerts file", process.env.SPREAD_ALERTS_FILE ?? "/shared/spread-alerts.json")
      .option("--paper-file <path>", "spread-book's alerts file for its paper trades", process.env.SPREAD_PAPER_ALERTS_FILE ?? "/shared/paper-spread-alerts.json");
  withSpreadsCommon(spreadsCmd.command("sync"))
    .description("Add, move and cancel spread stops to match spread-book's file; fetches nothing, and changes nothing if the file is missing or incomplete")
    .action((opts: SpreadsOpts) => cmdSpreadsSync(opts));
  withSpreadsCommon(spreadsCmd.command("check"))
    .description("Check live spread stops against live Schwab quotes (run after alert check)")
    .option("--regular-only", "Only poll during the regular session (default also polls pre/post market)")
    .option("--ignore-hours", "Poll regardless of market hours")
    .action((opts: SpreadsOpts) => cmdSpreadsCheck(opts));
  withSpreadsCommon(spreadsCmd.command("list"))
    .description("List the live spread stops")
    .action((opts: SpreadsOpts) => cmdSpreadsList(opts));

  const ordersCmd = program.command("orders").description("Orders to Webull from the page (docs/WEBULL_SYNC_PLAN.md): the watcher and its authenticator");
  ordersCmd
    .command("totp-setup")
    .description("Print a new authenticator secret for ORDERS_TOTP_SECRET (writes nothing)")
    .action(() => cmdOrdersTotpSetup());
  withCommon(ordersCmd.command("watch"))
    .description("Long-poll the orders queue and send each order op to Webull, behind WEBULL_ORDERS, the authenticator and the limits")
    .option(...HOLDINGS_FILE_OPTION)
    .option(...configOption("supplies cashEquivalents"))
    .option(...WEBULL_TOKEN_OPTION)
    .option("--op-log <path>", "The op log ops pull keeps, so an order op is applied once", DEFAULT_OP_LOG)
    .option("--site-dir <path>", "The site directory; orders.json is written there and uploaded", "site")
    .option("--orders-state <path>", "Spent authenticator steps and today's order count", DEFAULT_ORDERS_STATE_FILE)
    .option("--orders-log <path>", "Every order op's result, with what was sent (private)", DEFAULT_ORDERS_LOG)
    .option("--heartbeat <path>", "Touched on every poll, for a container healthcheck")
    .option(...CACHE_DIR_OPTION)
    .option(...NO_CACHE_OPTION)
    .action((opts: OrdersWatchOpts) => cmdOrdersWatch(opts));

  const opsCmd = program.command("ops").description("Alert and holdings changes queued from the browser dashboard");
  const withOpsCommon = (cmd: Command): Command =>
    withAlertCommon(cmd)
      .option(...HOLDINGS_FILE_OPTION)
      .option("--op-log <path>", "Log of applied op results (makes re-applying an op a no-op)", DEFAULT_OP_LOG)
      // An op that brings in a new symbol caches its profile as it lands, so
      // the symbol's chart links get the right exchange without a manual fetch.
      .option(...FMP_API_KEY_OPTION)
      .option(...PROFILE_CACHE_DIR_OPTION)
      // A queued revisit.relevel fetches daily bars through the same cache the
      // batch pass uses, and holdings.cover reads ignoreSymbols from the config.
      .option(...NO_CACHE_OPTION)
      .option(...CACHE_DIR_OPTION)
      .option(...configOption());

  withOpsCommon(opsCmd.command("pull"))
    .description("Apply changes queued from the dashboard (OPS_QUEUE_URL in .env); does nothing when that's unset")
    .option("--wait <seconds>", "Long-poll this long for the first op (0-20)", (v) => parseInt(v, 10), 0)
    .option("--max <n>", "Stop after this many ops (default: no limit, so one run empties the queue)", (v) => parseInt(v, 10))
    .action((opts: OpsPullOpts) => cmdOpsPull(opts));

  withOpsCommon(opsCmd.command("apply"))
    .description("Apply one op from a JSON file, with no AWS involved: {id, type, params, target?, expect?} (types: src/ops/apply.ts)")
    .requiredOption("--file <path>", "The op, as JSON")
    .action((opts: OpsApplyOpts) => cmdOpsApply(opts));

  program
    .command("mcp")
    .description("Serve the dashboard's agent tools over MCP (stdio, or Streamable HTTP with --http); see docs/MCP.md")
    .option("--http [port]", "Serve Streamable HTTP at http://<host>:<port>/mcp instead of stdio (default port 4180)")
    .option("--host <address>", "Address for --http; anything but loopback also needs MCP_HTTP_TOKEN", "127.0.0.1")
    .option("--site-url <url>", "The published dashboard (default: DASHBOARD_URL, else https://CUSTOM_DOMAIN from .env)")
    .option("--read-only", "Offer no tools that change anything, even with an ops token")
    .option("--allow-holdings", "Offer the holdings tools (positions, lots, stops, stories): their output goes to the agent's model")
    .option("--require-approval", "Offer write tools only to clients that can ask the person to approve each change (MCP elicitation)")
    .option("--pending-file <path>", "Where changes queued through this server are remembered until they apply", DEFAULT_MCP_PENDING)
    .action((opts: McpCmdOpts) => cmdMcp(opts));

  const holdingsCmd = program.command("holdings").description("Track holdings (lots, stops) and basis-relative alerts");

  const withHoldingsCommon = (cmd: Command): Command =>
    withCommon(cmd).option(...HOLDINGS_FILE_OPTION);
  /** For the commands that change a lot or stop: those close the symbol's open queue entries. */
  const withHoldingsChange = (cmd: Command): Command =>
    withHoldingsCommon(cmd).option("--revisits-file <path>", "Path to the revisit-queue JSON store", "revisits.json");

  withHoldingsCommon(holdingsCmd.command("cover"))
    .description(
      "Move each newly bought symbol's price alert to 10% above the lot's price, then create a starting alert " +
        "for each held position that has none (10% above basis, or just above price)"
    )
    .option("--alerts-file <path>", "Path to the alerts JSON store", "alerts.json")
    .option("--revisits-file <path>", "Path to the revisit-queue JSON store; a moved alert closes its symbol's open entries", "revisits.json")
    .option(...configOption("supplies ignoreSymbols"))
    .option("--dry-run", "Print the plan without writing anything")
    .action((opts: HoldingsCoverOpts) => cmdHoldingsCover(opts));

  withHoldingsCommon(holdingsCmd.command("import"))
    .description("One-time import of Webull holdings CSV exports into lots")
    .requiredOption(
      "--csv <account=path>",
      "Account label and file, e.g. roth=webull_roth.csv (repeatable)",
      (val, prev: string[]) => [...prev, val],
      [] as string[]
    )
    .option("--purchase-date <YYYY-MM-DD>", "Purchase date for every imported lot (the export carries none)")
    .option("--replace", "Clear existing lots first instead of adding to them")
    .option("--dry-run", "Print the plan without writing anything")
    .action((opts: HoldingsImportOpts) => cmdHoldingsImport(opts));

  withCommon(holdingsCmd.command("sync"))
    .description("Bring the webull holdings in line with the mapped Webull accounts, and record their cash")
    .option(...HOLDINGS_FILE_OPTION)
    .option(...configOption("supplies cashEquivalents"))
    .option(...WEBULL_TOKEN_OPTION)
    .option("--order-cache-dir <path>", "Where each account's order history is kept between runs", DEFAULT_ORDER_CACHE_DIR)
    .option("--history-from <YYYY-MM-DD>", "On a first or full read, start here (default: all of Webull's history, from 2018-05-21)")
    .option("--full-history", "Read the whole order history again instead of the days since the last run")
    .option("--dry-run", "Print the plan without changing holdings.json (the order-history cache is still kept)")
    .option("--alerts-file <path>", "Path to the alerts JSON store", "alerts.json")
    .option("--revisits-file <path>", "Path to the revisit-queue JSON store; a stop sale is queued there", "revisits.json")
    .action((opts: HoldingsSyncOpts) => cmdHoldingsSync(opts));

  withHoldingsChange(holdingsCmd.command("add-lot"))
    .description("Record a purchase lot")
    .requiredOption("--symbol <symbol>", "Ticker symbol")
    .requiredOption("--count <n>", "Shares purchased")
    .requiredOption("--basis <price>", "Price paid per share")
    .option("--date <yyyy-mm-dd>", "Purchase date (default: today)")
    .action((opts: HoldingsAddLotOpts) => cmdHoldingsAddLot(opts));

  withHoldingsCommon(holdingsCmd.command("list"))
    .description("List holdings with blended basis, last purchase date, and stops")
    .option("--symbol <symbol>", "Only show this symbol")
    .action((opts: HoldingsListOpts) => cmdHoldingsList(opts));

  const stopCmd = holdingsCmd.command("stop").description("Manage stops (record-keeping only, not live-monitored yet)");

  withHoldingsCommon(stopCmd.command("add"))
    .description("Record a stop")
    .requiredOption("--symbol <symbol>", "Ticker symbol")
    .requiredOption("--price <price>", "Stop price")
    .option("--count <n>", "Shares covered (default: all currently held, tracked dynamically)")
    .action((opts: HoldingsStopAddOpts) => cmdHoldingsStopAdd(opts));

  withHoldingsCommon(stopCmd.command("list"))
    .description("List stops")
    .option("--symbol <symbol>", "Only show this symbol")
    .action((opts: HoldingsListOpts) => cmdHoldingsStopList(opts));

  withHoldingsCommon(stopCmd.command("remove <id>"))
    .description("Remove a stop by id")
    .action((id: string, opts: HoldingsCommonOpts) => cmdHoldingsStopRemove(id, opts));

  withHoldingsCommon(holdingsCmd.command("check"))
    .description("Check holdings for the 10%-above-basis, month-stagnant, and 3%-appreciation alerts")
    .option(...configOption("supplies ignoreSymbols"))
    .option(...PROFILE_CACHE_DIR_OPTION)
    .action((opts: HoldingsCommonOpts & { config: string; profileCacheDir: string }) => cmdHoldingsCheck(opts));

  const profileCmd = program
    .command("profile")
    .description("Cache ticker sector/industry/description data (Financial Modeling Prep)");
  const withProfileCommon = (cmd: Command): Command =>
    cmd
      .option(...FMP_API_KEY_OPTION)
      .option("--cache-dir <path>", "Directory for the profile cache", ".cache/profiles");

  withProfileCommon(profileCmd.command("fetch"))
    .description("Populate the profile cache (250 requests/day free-tier budget, tracked across runs)")
    .option("--symbol <symbol>", "Fetch this symbol (repeatable)", repeatable, [] as string[])
    .option("--csv <path>", "Also include symbols from this TradingView CSV export (repeatable)", repeatable, [] as string[])
    .option("--all-known", "Also include every symbol seen in history/, holdings.json, and alerts.json")
    .option("--refresh", "Re-fetch symbols that are already cached")
    .option("--history-dir <path>", "Directory of per-ticker history JSON files", "history")
    .option(...HOLDINGS_FILE_OPTION)
    .option("--alerts-file <path>", "Path to the alerts JSON store", "alerts.json")
    .action((opts: ProfileFetchOpts) => cmdProfileFetch(opts));

  withProfileCommon(profileCmd.command("list"))
    .description("List cached profiles, sorted by sector")
    .option("--sector <sector>", "Only show this sector")
    .action((opts: ProfileListOpts) => cmdProfileList(opts));

  withProfileCommon(profileCmd.command("show"))
    .description("Show one cached profile in full, including its description")
    .requiredOption("--symbol <symbol>", "Ticker symbol")
    .action((opts: ProfileShowOpts) => cmdProfileShow(opts));

  return program;
}

/** Beside the repo's other caches, wherever the process was started from. */
const DEFAULT_MCP_PENDING = fileURLToPath(new URL("../.cache/mcp-pending.json", import.meta.url));

interface McpCmdOpts {
  http?: string | true;
  host: string;
  siteUrl?: string;
  readOnly?: boolean;
  allowHoldings?: boolean;
  requireApproval?: boolean;
  pendingFile: string;
}

async function cmdMcp(opts: McpCmdOpts): Promise<void> {
  // An MCP client starts this from wherever it likes, so the working
  // directory's .env may not be this repo's. Fall back to the one beside the
  // code; values already in the environment win, as usual.
  loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
  const domain = process.env.CUSTOM_DOMAIN?.trim();
  const siteUrl = opts.siteUrl ?? process.env.DASHBOARD_URL?.trim() ?? (domain ? `https://${domain}` : null);
  if (!siteUrl) {
    // stderr, never stdout: on stdio stdout is the protocol.
    process.stderr.write("equity-watch mcp: no site to serve. Pass --site-url, or set DASHBOARD_URL or CUSTOM_DOMAIN in .env.\n");
    process.exitCode = 1;
    return;
  }
  // The same pair scripts/deploy-stack.sh gives CloudFront, when the site has basic auth.
  const basicUser = process.env.BASIC_AUTH_USER?.trim();
  const basicPassword = process.env.BASIC_AUTH_PASSWORD?.trim();
  const { runMcpServer } = await import("./mcp/server.js");
  await runMcpServer({
    siteUrl,
    token: process.env.OPS_TOKEN?.trim() || null,
    basicAuth: basicUser && basicPassword ? `${basicUser}:${basicPassword}` : null,
    readOnly: opts.readOnly === true,
    allowHoldings: opts.allowHoldings === true,
    requireApproval: opts.requireApproval === true,
    pendingFile: opts.pendingFile,
    http: opts.http === undefined ? null : opts.http === true ? 4180 : parseInt(opts.http, 10),
    host: opts.host,
    httpToken: process.env.MCP_HTTP_TOKEN?.trim() || null,
  });
}

// Not a string comparison of import.meta.url and argv[1]: that never matches
// on Windows, so the CLI silently did nothing there (see src/entrypoint.ts).
if (isEntryPoint(import.meta.url)) {
  buildProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      // An expired Schwab login is the one failure the scheduled script must
      // tell apart from every other: it is expected (7-day refresh tokens),
      // only a browser login fixes it, and the run should still go on to
      // publish that fact rather than abort. Hence its own exit code.
      if (err instanceof SchwabAuthError && err.expired) {
        console.error(`Schwab login expired: ${err.message}`);
        console.error("Re-authorize with: node dist/cli.js schwab-login");
        process.exit(EXIT_SCHWAB_LOGIN_EXPIRED);
      }
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exit(1);
    });
}

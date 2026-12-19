/**
 * Fixture alerts, holdings and fires for the Playwright suite: one alert of
 * each kind the page treats differently when editing, a couple of positions,
 * and enough triggers to render a queue, a story and a `held` tag. Shared by
 * the local server and the specs, so it must stay free of side effects.
 */

import type { AutoChange } from "../src/alerts/autoLog.js";
import type { MaAlert, StaticAlert, TrailingAlert, VolumeAlert } from "../src/alerts/models.js";
import { scoreRevisit, type RevisitEntry } from "../src/alerts/revisit.js";
import type { CompanyInfo } from "../src/dashboard.js";
import type { HoldingsStore } from "../src/holdings/models.js";
import type { SpreadStopsStore } from "../src/spreads/spreadStops.js";

/** The fake ops endpoint accepts exactly this bearer token. */
export const OPS_TOKEN = "x".repeat(32);

function base(id: string, symbol: string, price: number) {
  return {
    id,
    symbol,
    status: "live" as const,
    createdAt: "2026-08-10T13:30:00.000Z",
    livePriceAtCreation: price,
    watchingSince: "2026-08-10T13:30:00.000Z",
    watchingSinceApprox: false,
    priceAtWatchStart: price,
    triggerCount: 0,
    lastTriggeredAt: null,
    lastTriggerPrice: null,
    mutedUntil: null,
    triggerSnapshot: null,
  };
}

export const PRICES: Record<string, number> = { AA: 46.34, MSFT: 420, TSLA: 242, SPY: 575, NVDA: 180 };

export const STATIC: StaticAlert = {
  ...base("st000001", "AA", PRICES.AA),
  kind: "static",
  side: "above",
  direction: "up",
  level: 55,
  lastKnownSide: "below",
};

export const STATIC_WITH_VOLUME: StaticAlert = {
  ...base("st000002", "MSFT", PRICES.MSFT),
  kind: "static",
  side: "below",
  direction: "either",
  level: 400,
  lastKnownSide: "above",
  volumeCondition: { ratio: 1.5, mode: "today" },
  // Crossed, and waiting on volume traded since.
  primed: { at: "2026-10-01T18:05:00.000Z", price: 401.2, direction: "up" },
};

export const TRAILING: TrailingAlert = {
  ...base("tr000001", "TSLA", PRICES.TSLA),
  kind: "trailing",
  side: "below",
  near: 250,
  trailType: "percent",
  trailValue: 3,
  extremePrice: 240,
  extremeAt: "2026-09-14T15:00:00.000Z",
};

export const MOVING_AVERAGE: MaAlert = {
  ...base("ma000001", "SPY", PRICES.SPY),
  kind: "ma",
  maType: "sma",
  period: 200,
  timeframe: "1D",
  trigger: "cross",
  from: "below",
  marginPct: 0.25,
  lastSide: "above",
  inBand: false,
  lastLevel: 560,
  lastEvaluatedAt: null,
  lastFiredBucket: null,
  lastEvent: null,
  lastApproachedFrom: null,
};

export const VOLUME_ONLY: VolumeAlert = {
  ...base("vo000001", "NVDA", PRICES.NVDA),
  kind: "volume",
  volume: { threshold: 5_000_000, mode: "period", periodValue: 30, periodUnit: "m" },
};

export const FIXTURE_ALERTS = [STATIC, STATIC_WITH_VOLUME, TRAILING, MOVING_AVERAGE, VOLUME_ONLY];

/** ATR(14) by symbol for the alert rows: AA sits -4.8 ATRs under its 55, MSFT 2.5 over its 400. */
export const FIXTURE_ATRS = new Map([["AA", 1.8], ["MSFT", 8], ["TSLA", 9.68], ["SPY", 5]]);

/** Published only inside vault.json, sealed with OPS_TOKEN. */
export const HOLDINGS: HoldingsStore = {
  lots: [
    { id: "lot00001", symbol: "AA", count: 10, basisPerShare: 40, purchaseDate: "2026-09-01", createdAt: "2026-09-01T15:00:00.000Z", account: "roth" },
    { id: "lot00002", symbol: "AA", count: 5, basisPerShare: 44, purchaseDate: "2026-09-08", createdAt: "2026-09-08T15:00:00.000Z", account: "margin" },
    { id: "lot00003", symbol: "TSLA", count: 2, basisPerShare: 260, purchaseDate: "2026-08-20", createdAt: "2026-08-20T15:00:00.000Z" },
  ],
  stops: [{ id: "stop0001", symbol: "AA", count: null, stopPrice: 38, createdAt: "2026-09-02T15:00:00.000Z" }],
  alertState: [],
  // The last Webull read (docs/WEBULL_SYNC_PLAN.md): one position to adopt, and
  // AA's margin lot, which agrees with Webull, to link.
  webull: {
    readAt: "2026-10-25T14:00:00.000Z",
    accounts: [
      {
        label: "margin",
        accountType: "MARGIN",
        cash: { cash: 1200, settledCash: 1200, unsettledCash: 0, cashEquivalents: 9150, cashEquivalentPrice: 91.5, total: 10350 },
        cashStatus: "ok",
        lowCash: null,
        unmatched: [
          {
            symbol: "NEWCO",
            count: 12,
            basis: 18.25,
            lastPrice: 19,
            adopt: [{ count: 12, basisPerShare: 18.25, purchaseDate: "2026-10-01", orderId: "ORDER-0009" }],
            fallback: null,
            ignored: false,
            booked: { "ORDER-0009": 12 },
          },
        ],
        links: [{ symbol: "AA", count: 5, basis: 44, webullCount: 5, differences: [], booked: {} }],
        flags: [],
        skipped: [],
      },
    ],
  },
};

/**
 * Fires, for the revisit queue, the recent-trigger list and the stories.
 *
 * Timestamps are relative to when this module loads rather than fixed dates,
 * so every entry stays inside buildDashboard's 7-day recent-triggers window
 * however long this suite lives. The clock time is pinned, so what a run
 * renders is otherwise deterministic. Days are counted back from now, and the
 * hour is set afterwards, which can only ever move an entry further into the
 * past - never past `now`.
 */
const daysAgo = (days: number, hour = 14): string => {
  const d = new Date(Date.now() - days * 86_400_000);
  d.setUTCHours(hour, 30, 0, 0);
  return d.toISOString();
};

/**
 * Two fires on AA, which HOLDINGS holds: enough for a story (narrative.ts
 * wants two) and for a `held` tag, with the newer one open so it also reaches
 * the queue. One on MSFT, which isn't held and so gets neither a tag nor a
 * story. Every alertId names a real fixture alert, so the trigger drawer's
 * "Alert" link resolves. All of it is invented - no real position or level.
 */
export const FIXTURE_REVISITS: RevisitEntry[] = [
  {
    id: "rv0000a1",
    alertId: STATIC.id,
    symbol: "AA",
    kind: "static",
    triggeredAt: daysAgo(5),
    triggerPrice: 44.1,
    atr: 1.23,
    levelAtTrigger: 43,
    condition: "price crosses above 43",
    direction: "up",
    session: "regular",
    watchingSince: daysAgo(90),
    watchingSinceApprox: false,
    priceAtWatchStart: 38,
    status: "applied",
    appliedFrom: 43,
    appliedTo: 55,
    suggestedLevel: 55,
    suggestedAt: daysAgo(5),
    suggestionBasis: "the trigger price plus its recent range",
    resolvedAt: daysAgo(4),
    ...scoreRevisit({ verdict: "CONFIRMED_BREAKOUT", pctMovePastLevel: 2.6, daysOpen: 5, heldPosition: true, volumeRatio: 1.8, volumeTrendRatio: 1.2, direction: "up" }),
  },
  {
    id: "rv0000a2",
    alertId: STATIC.id,
    symbol: "AA",
    kind: "static",
    triggeredAt: daysAgo(1),
    triggerPrice: 55.6,
    atr: 1.5,
    levelAtTrigger: 55,
    condition: "price crosses above 55",
    direction: "up",
    session: "regular",
    watchingSince: daysAgo(90),
    watchingSinceApprox: false,
    priceAtWatchStart: 38,
    status: "open",
    appliedFrom: null,
    appliedTo: null,
    suggestedLevel: 61,
    suggestedAt: daysAgo(1),
    suggestionBasis: "the trigger price plus its recent range",
    resolvedAt: null,
    ...scoreRevisit({ verdict: "WATCH", pctMovePastLevel: 1.1, daysOpen: 1, heldPosition: true, volumeRatio: 1.4, volumeTrendRatio: 1.1, direction: "up" }),
  },
  {
    id: "rv0000m1",
    alertId: STATIC_WITH_VOLUME.id,
    symbol: "MSFT",
    kind: "static",
    triggeredAt: daysAgo(2),
    triggerPrice: 396.4,
    levelAtTrigger: 400,
    condition: "price crosses below 400 with volume ≥ 1.5x normal today",
    direction: "down",
    session: "regular",
    watchingSince: daysAgo(60),
    watchingSinceApprox: false,
    priceAtWatchStart: 410,
    status: "open",
    appliedFrom: null,
    appliedTo: null,
    suggestedLevel: null,
    suggestedAt: null,
    suggestionBasis: null,
    resolvedAt: null,
    ...scoreRevisit({ verdict: "NO_CLOSE_CONFIRM", pctMovePastLevel: -0.9, daysOpen: 2, heldPosition: false, volumeRatio: 1.1, volumeTrendRatio: null, direction: "down" }),
  },
];

/**
 * Invented company profiles, so the page's names and sectors are exercised.
 * AA deliberately has no entry: a symbol with no cached profile must still
 * render as a bare ticker, which is the common case until `profile fetch` runs.
 */
export const FIXTURE_PROFILES = new Map<string, CompanyInfo>([
  ["MSFT", { name: "Microsoft Corporation", sector: "Technology", industry: "Software — Infrastructure" }],
  ["TSLA", { name: "Tesla, Inc.", sector: "Consumer Cyclical", industry: "Auto Manufacturers" }],
  ["SPY", { name: "SPDR S&P 500 ETF Trust", sector: null, industry: null }],
  ["NVDA", { name: "NVIDIA Corporation", sector: "Technology", industry: "Semiconductors" }],
]);

/**
 * Three spread stops from spread-book (src/spreads/): an NVDA put spread whose
 * stock has fallen through its stop (fired ten minutes ago), an MSFT call
 * spread still a little under its level, and a paper trade's MSFT call spread.
 */
export const SPREAD_FIRE_ID = "sf0000n1";
/** Stands in for SPREAD_BOOK_URL. */
export const SPREAD_BOOK_URL = "https://spread-book.example";
export const FIXTURE_SPREAD_STOPS: SpreadStopsStore = {
  schema: "equity-watch/spread-stops@1",
  syncedFrom: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  paperSyncedFrom: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  stops: [
    {
      key: "NVDA Nov 27th 175/180 Bull Put Spread|2026-11-27|175/180#1",
      symbol: "NVDA",
      direction: "down",
      level: 182.5,
      levelAsOf: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      spread: {
        name: "NVDA Nov 27th 175/180 Bull Put Spread", kind: "put", expiration: "2026-11-27",
        short: { strike: 180, type: "P" }, long: { strike: 175, type: "P" }, stopDebit: 1.86, shortDeltaAtLevel: 0.42,
        optionStratUrl: "https://optionstrat.com/FixtureNvda1",
      },
      status: "live",
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      cancelledAt: null,
      lastKnownSide: "below",
      fires: [{ id: SPREAD_FIRE_ID, at: new Date(Date.now() - 10 * 60_000).toISOString(), price: 181.9, level: 182.5, session: "regular" }],
    },
    {
      key: "MSFT Nov 20th 440/445 Bear Call Spread|2026-11-20|440/445#1",
      symbol: "MSFT",
      direction: "up",
      level: 431.2,
      levelAsOf: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      spread: {
        name: "MSFT Nov 20th 440/445 Bear Call Spread", kind: "call", expiration: "2026-11-20",
        short: { strike: 440, type: "C" }, long: { strike: 445, type: "C" }, stopDebit: 1.71, shortDeltaAtLevel: 0.38,
        optionStratUrl: null,
      },
      status: "live",
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      cancelledAt: null,
      lastKnownSide: "below",
      fires: [],
    },
    // A paper trade's stop (spread-book's paper book), on the same stock as a real one.
    {
      key: "paper:MSFT Nov 20th 445/450 Bear Call Spread|2026-11-20|445/450#1",
      symbol: "MSFT",
      direction: "up",
      level: 440,
      levelAsOf: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      spread: {
        name: "MSFT Nov 20th 445/450 Bear Call Spread", kind: "call", expiration: "2026-11-20",
        short: { strike: 445, type: "C" }, long: { strike: 450, type: "C" }, stopDebit: 1.52, shortDeltaAtLevel: 0.36,
        optionStratUrl: null,
      },
      status: "live",
      book: "paper",
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      cancelledAt: null,
      lastKnownSide: "below",
      fires: [],
    },
  ],
};

/**
 * Automatic changes for the Log view: two today, so today's day holds more
 * than one, and one each on two earlier days, which start collapsed. Invented
 * levels, as src/alerts/autoLog.ts writes them.
 */
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
export const FIXTURE_AUTO_LOG: AutoChange[] = [
  { id: "log00001", at: minutesAgo(2), kind: "follow", symbol: "MSFT", alertId: STATIC_WITH_VOLUME.id, from: 400, to: 372.5, text: "Followed price down: 400 → 372.5. Price 355 was 5.6 ATRs under the level (ATR 8); 1.5 ATR above price, rounded up to $2.50." },
  { id: "log00002", at: minutesAgo(3), kind: "purchase", symbol: "AA", alertId: STATIC.id, from: 61, to: 48.5, text: "Moved for a purchase: 61 → 48.5." },
  { id: "log00003", at: daysAgo(2), kind: "cover", symbol: "TSLA", alertId: null, from: null, to: 280, text: "Added a starting alert at 280 for a held position that had none." },
  { id: "log00004", at: daysAgo(6), kind: "follow", symbol: "SPY", alertId: null, from: 640, to: 612, text: "Followed price down: 640 → 612. Price 597 was 8.6 ATRs under the level (ATR 5); 1.5 ATR above price, rounded up to $1." },
];

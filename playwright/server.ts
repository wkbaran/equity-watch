/**
 * A local stand-in for the published site, for the Playwright suite.
 *
 * Serves the real page (web/) with dashboard.json and alerts.json built from
 * playwright/fixtures.ts by the same builders `dashboard --site` uses, so the
 * documents can't drift from the models. Also fakes the AWS side:
 *
 *   POST /api/ops   the ops Lambda: OPS_TOKEN gets 202 and the op is remembered,
 *                   anything else 401
 *   GET  /__release from now on dashboard.json carries opResults for the
 *                   remembered ops, as `ops pull` would publish them: adds
 *                   succeed, edits are rejected (so both toasts get exercised)
 *   GET  /__ops     the remembered op bodies, for assertions
 *   GET  /__cadence set the published drain watermark, interval and next-check
 *                   time, so specs can drive the countdown, the scheduler's own
 *                   next-run time, and the overdue warning
 *   GET  /__auth    publish (or clear) an expired Schwab login, so specs can
 *                   drive the banner and the "checks paused" schedule text
 *   GET  /orders.json  the order watcher's sealed status: answers to quote.read
 *                   (FIXTURE_QUOTE for any symbol), which are not remembered as ops
 *   GET  /__reset   forget ops, un-release, and restore the default cadence
 */

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RevisitEntry } from "../src/alerts/revisit.js";
import { stopOutEntries } from "../src/alerts/stopOuts.js";
import type { HoldingsStore, Sale } from "../src/holdings/models.js";
import { buildDashboard } from "../src/dashboard.js";
import { OP_TYPES, type OpResult } from "../src/ops/apply.js";
import type { Quote } from "../src/providers/schwab.js";
import { buildAlertRows } from "../src/web/alertsPage.js";
import { SITE_ASSETS, siteDocument } from "../src/web/site.js";
import { sealVault, vaultContents } from "../src/web/vault.js";
import { FIXTURE_ALERTS, FIXTURE_ATRS, FIXTURE_AUTO_LOG, FIXTURE_PROFILES, FIXTURE_REVISITS, FIXTURE_SPREAD_STOPS, HOLDINGS, OPS_TOKEN, PRICES, SPREAD_BOOK_URL } from "./fixtures.js";

const PORT = Number(process.env.PW_PORT ?? 4178);
const WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));
const TYPES: Record<string, string> = { html: "text/html", js: "text/javascript" };

type QueuedOp = { id: string; type: string; params: Record<string, unknown>; target?: Record<string, string> };
let ops: QueuedOp[] = [];
/**
 * Quotes the fake watcher has answered (quote.read), served sealed in orders.json
 * like the real one. Kept apart from `ops`, which specs count as queued changes.
 */
let watcherQuotes: Record<string, unknown>[] = [];
/** The fixture quote, for every symbol: inside the regular session, so the ticket sets a marketable limit from it. webull.e2e.ts expects these figures. */
const FIXTURE_QUOTE = { last: 40, bid: 39.98, ask: 40.02, session: "regular" };
let released = false;
/** /__release?results=none: set the watermark but publish no results, as a drain past the result cap would. */
let suppressResults = false;
/**
 * The cadence the real publisher measures (src/ops/schedule.ts). The watermark
 * has to sit in the past: an op queued before it is one a drain already
 * covered, and the page retires it on sight.
 */
const DEFAULT_CADENCE = { minutesAgo: 6, interval: 15 as number | null, nextInMin: null as number | null, maxStale: null as number | null };
let cadence = { ...DEFAULT_CADENCE };
/** Set by /__auth: what the publisher read out of the auth marker. */
let authExpiredSince: string | null = null;
/** Set by /__stopout: MSFT's position sold by its stop, queued like the sync queues one (stopOuts.ts). */
let stopOut = false;

function resultFor(op: QueuedOp): OpResult {
  const appliedAt = new Date().toISOString();
  if (op.type === "alert.add") {
    return { id: op.id, type: op.type, symbol: String(op.params.symbol), alertId: "added001", ok: true, message: `Added static alert added001: price crosses ${op.params.level}.`, appliedAt };
  }
  if (op.type === "alert.edit") {
    return { id: op.id, type: op.type, symbol: null, alertId: op.target?.alertId ?? null, ok: false, message: "Not edited: the alert changed since the page loaded.", appliedAt };
  }
  if (op.type === "alert.remove") {
    return { id: op.id, type: op.type, symbol: "AA", alertId: op.target?.alertId ?? null, ok: true, message: `Removed static alert ${op.target?.alertId}.`, appliedAt };
  }
  if (op.type === "revisit.dismiss") {
    return { id: op.id, type: op.type, symbol: "AA", alertId: op.target?.alertId ?? null, ok: true, message: `Dismissed revisit ${op.target?.revisitId} (AA) from the queue.`, appliedAt };
  }
  // Holdings results carry no sizes or prices, like the real ones. Reached
  // only by a known op type; the POST handler rejects anything else.
  const symbol = String(op.params.symbol ?? op.target?.symbol ?? "AA");
  return { id: op.id, type: op.type, symbol, alertId: null, ok: true, message: `Applied to ${symbol}.`, appliedAt };
}

/** The fixture stores, with MSFT bought and stopped out of when /__stopout is on. */
function stores(): { revisits: RevisitEntry[]; holdings: HoldingsStore } {
  if (!stopOut) return { revisits: FIXTURE_REVISITS, holdings: HOLDINGS };
  const sale: Sale = {
    id: "sale0001",
    symbol: "MSFT",
    count: 4,
    price: 401.25,
    soldOn: "2026-10-27",
    recordedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    lots: [{ lotId: "lot00009", count: 4, basisPerShare: 410, purchaseDate: "2026-10-01", emptied: true }],
    stopHit: { atr: null, stops: [{ stopPrice: 401.5, count: 4, createdAt: "2026-10-02T15:00:00.000Z" }] },
  };
  const holdings = { ...HOLDINGS, sales: [...(HOLDINGS.sales ?? []), sale] };
  return { revisits: [...FIXTURE_REVISITS, ...stopOutEntries(FIXTURE_REVISITS, FIXTURE_ALERTS, [sale])], holdings };
}

function documents() {
  const { revisits, holdings } = stores();
  const quotes = new Map<string, Quote>(Object.entries(PRICES).map(([symbol, lastPrice]) => [symbol, { lastPrice, totalVolume: 0 }]));
  const dashboard = buildDashboard({
    alerts: FIXTURE_ALERTS,
    revisits,
    holdings,
    quotes,
    now: new Date(),
    // The site build turns this on, so the fixture must too, or the page's
    // Approaching section is only ever exercised as empty.
    includeApproaching: true,
    profiles: FIXTURE_PROFILES,
    // One symbol with a known listing, so chart links (and get_chart_url) are
    // exercised with an exchange prefix as well as without.
    exchanges: new Map([["MSFT", "NASDAQ Global Select"]]),
    betas: new Map([["AA", -0.4], ["TSLA", 2.1]]),
    spreadStops: FIXTURE_SPREAD_STOPS,
    // AA's stop at 38 is 9 under its 47 high close, 1.8 ATRs of 5; TSLA has no stop.
    daily: new Map([
      ["AA", { atr: 5, highClose: 47 }],
      ["TSLA", { atr: 9.68, highClose: 255 }],
    ]),
  });
  const heldSymbols = new Set(HOLDINGS.lots.map((l) => l.symbol.toUpperCase()));
  return {
    "dashboard.json": siteDocument(dashboard, { holdings: false, ops: true, vault: true, spreadBookUrl: SPREAD_BOOK_URL }, {
      results: released && !suppressResults ? ops.map(resultFor) : [],
      processedThrough: released ? new Date().toISOString() : new Date(Date.now() - cadence.minutesAgo * 60_000).toISOString(),
      intervalMinutes: cadence.interval,
      authExpiredSince,
      nextCheckAt: cadence.nextInMin === null ? null : new Date(Date.now() + cadence.nextInMin * 60_000).toISOString(),
      maxStaleMinutes: cadence.maxStale,
    }),
    "alerts.json": { generatedAt: dashboard.generatedAt, alerts: buildAlertRows(FIXTURE_ALERTS, quotes, new Set(), new Map(), heldSymbols, FIXTURE_ATRS) },
    "vault.json": sealVault(vaultContents(dashboard, holdings, FIXTURE_SPREAD_STOPS), OPS_TOKEN),
    "log.json": { generatedAt: dashboard.generatedAt, changes: FIXTURE_AUTO_LOG },
  };
}

createServer(async (req, res) => {
  const send = (status: number, body: unknown, type = "application/json") => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname.replace(/^\//, "") || "index.html";

  if (path === "api/ops") {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST") return send(405, { error: "POST only" });
    if (req.headers.authorization !== `Bearer ${OPS_TOKEN}`) return send(401, { error: "Bad or missing token" });
    const op = JSON.parse(body) as QueuedOp;
    // The real Lambda rejects a type it doesn't know (its TARGET_KEY in
    // infra/cloudformation.yaml). Reject here too: falling through to a
    // generic success meant a page that queued a type nothing could apply
    // passed the whole suite and failed only after a deploy.
    if (!(OP_TYPES as readonly string[]).includes(op.type)) {
      return send(400, { error: "Unknown op type" });
    }
    if (op.type === "quote.read") {
      // The order watcher answers these in seconds, through orders.json.
      watcherQuotes = [{ id: op.id, symbol: String(op.target?.symbol ?? "").toUpperCase(), ok: true, message: "", ...FIXTURE_QUOTE, tradeTime: new Date().toISOString(), at: new Date().toISOString() }, ...watcherQuotes].slice(0, 10);
      return send(202, { id: op.id, queued: true });
    }
    ops.push(op);
    return send(202, { id: op.id, queued: true });
  }
  if (path === "__release") {
    released = true;
    suppressResults = url.searchParams.get("results") === "none";
    return send(200, { released, suppressResults });
  }
  if (path === "__ops") return send(200, ops);
  if (path === "__cadence") {
    const interval = url.searchParams.get("interval");
    const next = url.searchParams.get("nextInMin");
    const maxStale = url.searchParams.get("maxStale");
    cadence = {
      minutesAgo: Number(url.searchParams.get("minutesAgo") ?? 0),
      interval: interval === "none" ? null : Number(interval ?? DEFAULT_CADENCE.interval),
      nextInMin: next === null ? null : Number(next),
      maxStale: maxStale === null ? null : Number(maxStale),
    };
    return send(200, cadence);
  }
  if (path === "__auth") {
    const min = url.searchParams.get("expiredMinAgo");
    authExpiredSince = min === null ? null : new Date(Date.now() - Number(min) * 60_000).toISOString();
    return send(200, { authExpiredSince });
  }
  if (path === "__stopout") {
    stopOut = url.searchParams.get("on") !== "false";
    return send(200, { stopOut });
  }
  if (path === "__reset") {
    authExpiredSince = null;
    stopOut = false;
    ops = [];
    watcherQuotes = [];
    released = false;
    suppressResults = false;
    cadence = { ...DEFAULT_CADENCE };
    return send(200, { reset: true });
  }
  if (path === "dashboard.json" || path === "alerts.json" || path === "vault.json" || path === "log.json") return send(200, documents()[path]);
  if (path === "orders.json") return watcherQuotes.length > 0 ? send(200, sealVault({ results: [], quotes: watcherQuotes } as never, OPS_TOKEN)) : send(404, { error: "Not found" });
  if (SITE_ASSETS.includes(path)) {
    return send(200, await readFile(join(WEB_DIR, path)), TYPES[path.split(".").pop() ?? ""] ?? "application/octet-stream");
  }
  send(404, { error: "not found" });
}).listen(PORT, () => console.log(`playwright site on http://localhost:${PORT}`));

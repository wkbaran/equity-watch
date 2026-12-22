/**
 * Applies one order op: the only code that sends orders to Webull
 * (docs/WEBULL_SYNC_PLAN.md, phases 4-6). Run by `orders watch`, never by
 * `ops pull`.
 *
 * Every op passes the same gate first, in this order, and is refused at the
 * first that fails:
 *   1. WEBULL_ORDERS=on (the kill switch);
 *   2. a valid, unused authenticator code (params.code), one per op even when
 *      the op is `stops.update`, which carries several stop changes;
 *   3. an account WEBULL_ACCOUNTS maps and ORDERS_ACCOUNTS allows;
 *   4. under ORDERS_MAX_PER_DAY orders sent today (stops and cancels are free).
 * Then each type reads the account fresh from Webull (positions, cash, open
 * orders: never the last sync's copy, which can be 15 minutes old) and checks
 * its own rules before anything is sent.
 *
 * Messages are published (opResults), so they name the symbol and nothing
 * else: no account, count or price. `detail` says exactly what was sent and
 * travels only in the sealed orders.json and the local orders log.
 */

import { createHash } from "node:crypto";
import { holdingKey, type HoldingsStore } from "../holdings/models.js";
import { loadHoldingsStore } from "../holdings/store.js";
import type { Op, Outcome } from "../ops/apply.js";
import { stringField } from "../ops/validate.js";
import {
  WORKING_STATUSES,
  WebullAuthError,
  WebullError,
  type NewOrder,
  type OrderChange,
  type OrderPlaced,
  type OrderPreview,
  type WebullBalance,
  type WebullOrder,
  type WebullPosition,
} from "../providers/webull.js";
import { errorText } from "../errorText.js";
import { SchwabAuthError } from "../providers/schwab.js";
import type { Session } from "../marketHours.js";
import { MARKET_TIME_ZONE, wallClock } from "../timezone.js";
import { loadOrdersState, saveOrdersState, type OrdersConfig, type StopFollowUp } from "./config.js";
import { verifyTotp } from "./totp.js";

export { ORDER_OP_TYPES, isOrderOp, type OrderOpType } from "../ops/orderTypes.js";

/** The Webull calls an order needs; WebullClient has them, tests fake them. */
export interface OrderClient {
  positions(accountId: string): Promise<WebullPosition[]>;
  balance(accountId: string): Promise<WebullBalance>;
  openOrders(accountId: string): Promise<WebullOrder[]>;
  orderDetail(accountId: string, clientOrderId: string): Promise<WebullOrder[]>;
  previewOrder(accountId: string, order: NewOrder): Promise<OrderPreview>;
  placeOrders(accountId: string, orders: NewOrder[], clientComboOrderId?: string): Promise<OrderPlaced>;
  replaceOrder(accountId: string, change: OrderChange): Promise<OrderPlaced>;
  cancelOrder(accountId: string, clientOrderId: string): Promise<OrderPlaced>;
}

export interface OrderContext {
  client: OrderClient;
  /** Lot label -> Webull account id (WEBULL_ACCOUNTS). */
  accountIds: Map<string, string>;
  holdingsFile: string;
  config: OrdersConfig;
  stateFile: string;
  /** cashEquivalents from the config; the first held one funds buys and covers margin. */
  cashEquivalents: string[];
  /** A last price for a symbol Webull doesn't hold here (Schwab); null when there is none. */
  quote(symbol: string): Promise<number | null>;
  /**
   * The current bid and ask (Schwab), which BIL is bought and sold at; null when
   * either is missing. Throws when Schwab can't be read, so an expired login
   * reads as that and not as a missing quote.
   */
  bidAsk(symbol: string): Promise<{ bid: number; ask: number } | null>;
  /** The market session at `now` from Schwab's hours (holidays, half days); absent or throwing, the weekday clock decides. */
  marketSession?(now: Date): Promise<Session>;
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export interface OrderOutcome extends Outcome {
  /** Private: what was sent and what came back. Never published unsealed. */
  detail: string;
}

/** A buy or sell limit this far from the last price is refused as a likely typo. */
export const FAT_FINGER = 0.2;
/** Outside the regular session a cash equivalent's book thins: refuse a bid-ask spread wider than this share of the price. */
export const MAX_EXTENDED_SPREAD = 0.0025;
/** How long a Roth buy waits for the BIL sale funding it to fill. */
export const FUNDING_WAIT_MS = 3 * 60 * 1000;
const FUNDING_POLL_MS = 5000;

const ok = (symbol: string | null, message: string, detail: string): OrderOutcome => ({ symbol, alertId: null, ok: true, message, detail });
const no = (symbol: string | null, message: string, detail = ""): OrderOutcome => ({ symbol, alertId: null, ok: false, message, detail: detail || message });

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function numField(value: unknown, key: string): number | null {
  const v = field(value, key);
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** A price as Webull takes it: cents at $1 and over, four places under. */
export function px(n: number): string {
  return n >= 1 ? n.toFixed(2) : n.toFixed(4);
}

/** Rounds to the tick the price will be sent at, so guards judge the price Webull gets. */
function tick(n: number): number {
  return Number(px(n));
}

/**
 * A client order id from the op id and the order's role in it: 32 characters,
 * Webull's maximum, and the same every time the op is applied. Webull refuses a
 * repeated client id, and each send first looks the id up, so a redelivered
 * op (a crash after Webull accepted it) can't place a second order.
 */
export function clientOrderId(opId: string, role: string): string {
  return `ew${createHash("sha256").update(`${opId}:${role}`).digest("hex").slice(0, 30)}`;
}

/** Regular session, Monday to Friday 09:30-16:00 New York. Holidays aren't known here; Webull refuses those. */
export function inRegularSession(now: Date): boolean {
  const w = wallClock(now, MARKET_TIME_ZONE);
  const day = new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
  const minute = w.hour * 60 + w.minute;
  return day >= 1 && day <= 5 && minute >= 9 * 60 + 30 && minute < 16 * 60;
}

/** Pre-market, regular and after-hours together: Monday to Friday 04:00-20:00 New York. */
export function inExtendedHours(now: Date): boolean {
  const w = wallClock(now, MARKET_TIME_ZONE);
  const day = new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
  const minute = w.hour * 60 + w.minute;
  return day >= 1 && day <= 5 && minute >= 4 * 60 && minute < 20 * 60;
}

/**
 * The session a cash equivalent's order goes out in: the regular session when
 * it is open, otherwise extended hours, so moving cash in or out of BIL needn't
 * wait for the open (the user's call, 2026-10-28). Null with the market closed.
 *
 * Read from Schwab's market hours when the watcher has them, and from the
 * weekday clock only when it can't: on 2026-11-27, the half day after
 * Thanksgiving, the clock said "regular" at 13:31 New York, half an hour after
 * the close, and Webull refused the CORE day order it sent.
 */
async function bilSession(ctx: OrderContext): Promise<"CORE" | "ALL" | null> {
  const now = ctx.now();
  let session: Session | null = null;
  try {
    session = (await ctx.marketSession?.(now)) ?? null;
  } catch {
    /* hours unknown: the clock below */
  }
  if (session === null) {
    return inRegularSession(now) ? "CORE" : inExtendedHours(now) ? "ALL" : null;
  }
  return session === "regular" ? "CORE" : session === "closed" ? null : "ALL";
}

function newOrder(
  id: string,
  symbol: string,
  side: "BUY" | "SELL",
  type: NewOrder["order_type"],
  quantity: number,
  prices: { limit?: number; stop?: number },
  tif: "DAY" | "GTC",
  session: "CORE" | "ALL",
  combo: NewOrder["combo_type"] = "NORMAL"
): NewOrder {
  return {
    client_order_id: id,
    combo_type: combo,
    symbol,
    instrument_type: "EQUITY",
    market: "US",
    side,
    order_type: type,
    quantity: String(quantity),
    time_in_force: tif,
    support_trading_session: session,
    entrust_type: "QTY",
    ...(prices.limit !== undefined ? { limit_price: px(prices.limit) } : {}),
    ...(prices.stop !== undefined ? { stop_price: px(prices.stop) } : {}),
  };
}

function describe(o: NewOrder): string {
  const price = [o.stop_price !== undefined ? `stop ${o.stop_price}` : "", o.limit_price !== undefined ? `limit ${o.limit_price}` : ""].filter(Boolean).join(" ");
  return `${o.side.toLowerCase()} ${o.quantity} ${o.symbol} ${o.order_type.toLowerCase()}${price ? ` ${price}` : ""} ${o.time_in_force} ${o.support_trading_session} (${o.client_order_id})`;
}

/** What one account looks like right now. */
interface Account {
  label: string;
  id: string;
  type: string;
  positions: WebullPosition[];
  balance: WebullBalance;
  open: WebullOrder[];
}

async function readAccount(ctx: OrderContext, label: string, id: string, store: HoldingsStore): Promise<Account> {
  const [positions, balance, open] = [await ctx.client.positions(id), await ctx.client.balance(id), await ctx.client.openOrders(id)];
  const type = store.webull?.accounts.find((a) => a.label === label)?.accountType ?? "";
  return { label, id, type, positions, balance, open: open.filter((o) => WORKING_STATUSES.has(o.status)) };
}

function held(account: Account, symbol: string): WebullPosition | undefined {
  return account.positions.find((p) => p.symbol === symbol && (p.instrumentType === "EQUITY" || p.instrumentType === "STOCK"));
}

/** Shares of `symbol` already promised to working sell orders, leaving out `except` (the order being changed). */
function promised(account: Account, symbol: string, except?: string): number {
  return account.open
    .filter((o) => o.symbol === symbol && o.side === "SELL" && o.clientOrderId !== except)
    .reduce((n, o) => n + Math.max(0, o.totalQuantity - o.filledQuantity), 0);
}

/** Whole shares that may still be sold: a stop or sell can't be for a fraction (Webull), or for shares another sell has. */
function sellable(account: Account, symbol: string, except?: string): number {
  const p = held(account, symbol);
  return p === undefined ? 0 : Math.max(0, Math.floor(p.quantity + 1e-9) - Math.ceil(promised(account, symbol, except) - 1e-9));
}

function wholeShares(n: number | null): n is number {
  return n !== null && Number.isInteger(n) && n >= 1;
}

/** The first cash equivalent held in the account, which funds buys and covers margin. */
function parking(ctx: OrderContext, account: Account): WebullPosition | undefined {
  for (const symbol of ctx.cashEquivalents) {
    const p = held(account, symbol);
    if (p !== undefined && p.quantity >= 1) {
      return p;
    }
  }
  return undefined;
}

type BilPrice = { price: number } | { why: string; detail: string };

/**
 * The price a cash equivalent trades at here: bought at the ask, sold at the
 * bid (the user's rule, 2026-10-26), so it fills without paying past the
 * spread. Refused with no quote, one too far from the last price to trust, or
 * a thin book outside the regular session. `why` is published, so it carries
 * no number; `detail` does.
 */
async function bilPrice(ctx: OrderContext, symbol: string, side: "BUY" | "SELL", last: number | null, session: "CORE" | "ALL"): Promise<BilPrice> {
  const want = side === "BUY" ? "ask" : "bid";
  let quote: { bid: number; ask: number } | null;
  try {
    quote = await ctx.bidAsk(symbol);
  } catch (err) {
    const why = err instanceof SchwabAuthError && err.expired ? "the Schwab login has expired" : `Schwab couldn't be read for a ${symbol} quote`;
    return { why, detail: errorText(err) };
  }
  if (quote === null) return { why: `Schwab's quote has no ${symbol} ${want}`, detail: "no bid or ask in the quote" };
  const price = quote[want];
  if (!(price > 0)) return { why: `Schwab's quote has no ${symbol} ${want}`, detail: `bid ${quote.bid}, ask ${quote.ask}` };
  if (last !== null && last > 0 && Math.abs(price - last) > last * FAT_FINGER) {
    return { why: `the ${want} is too far from the last price to trust`, detail: `bid ${quote.bid}, ask ${quote.ask}, last ${last}` };
  }
  if (session === "ALL" && quote.ask - quote.bid > price * MAX_EXTENDED_SPREAD) {
    return { why: "the spread is too wide outside the regular session", detail: `bid ${quote.bid}, ask ${quote.ask}` };
  }
  return { price: tick(price) };
}

/** Why a Webull call failed, in words that can be published. Null: worth another try as it stands (an outage, a rate limit). */
function webullFailure(err: unknown): string | null {
  if (err instanceof WebullAuthError) return "the Webull login expired. Run webull-login on the machine that runs the checks, then send it again.";
  if (!(err instanceof WebullError) || err.status === 0 || err.status === 429 || err.status >= 500) return null;
  if (err.status === 401) return "Webull turned the request away without saying the login expired. Try it again.";
  return "Webull refused it.";
}

export async function applyOrderOp(op: Op, ctx: OrderContext): Promise<OrderOutcome> {
  const symbol = stringField(op.target, "symbol")?.trim().toUpperCase() || null;
  if (!ctx.config.enabled) {
    return no(symbol, "Not sent: orders are switched off (WEBULL_ORDERS).");
  }
  if (ctx.config.totpSecret === null) {
    return no(symbol, "Not sent: no authenticator is set up for orders (ORDERS_TOTP_SECRET).");
  }

  const state = loadOrdersState(ctx.stateFile);
  const used = new Set(state.usedTotpSteps);
  const code = field(op.params, "code");
  const verified = verifyTotp(ctx.config.totpSecret, typeof code === "string" ? code.trim() : "", ctx.now(), used);
  if (!verified.ok) {
    return no(symbol, `Not sent: ${verified.reason}`);
  }
  // Spent before anything is sent, so the code can't be replayed even if this op fails later.
  state.usedTotpSteps = [...used, verified.step].sort((a, b) => b - a).slice(0, 20);
  saveOrdersState(ctx.stateFile, state);

  // Several stops, possibly in several accounts: each change gets the account
  // check below on its own. Stops count toward no daily limit.
  if (op.type === "stops.update") {
    return updateStops(op, ctx);
  }

  const label = stringField(op.target, "account")?.trim() ?? "";
  const accountId = ctx.accountIds.get(label);
  if (accountId === undefined || (ctx.config.accounts !== null && !ctx.config.accounts.has(label))) {
    return no(symbol, "Not sent: that account isn't one orders may be placed in.");
  }
  const today = wallClock(ctx.now(), MARKET_TIME_ZONE);
  const day = `${today.year}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`;
  const sentToday = state.day === day ? state.sentToday : 0;
  // Stops count for nothing: one sits under the price on shares already held, so it
  // adds no exposure, and re-levelling every stop at the close is dozens of ops.
  const counts = !op.type.startsWith("stop.") && op.type !== "order.cancel";
  if (counts && sentToday >= ctx.config.maxPerDay) {
    return no(symbol, "Not sent: today's order limit (ORDERS_MAX_PER_DAY) is reached.");
  }

  const store = loadHoldingsStore(ctx.holdingsFile);
  let outcome: OrderOutcome;
  let accountRead = false;
  try {
    const account = await readAccount(ctx, label, accountId, store);
    accountRead = true;
    outcome = await byType(op, ctx, account, store, symbol);
  } catch (err) {
    if (err instanceof WebullAuthError && accountRead) {
      // Something may already have gone out before the login died.
      return no(symbol, "The Webull login expired partway through. Check the order in the Webull app before sending it again.", err.message);
    }
    // Webull refused the order itself (buying power, a halted symbol, a bad
    // price), or the login is dead: a result, not a reason to retry. A retry
    // would only find the code spent.
    const reason = webullFailure(err);
    if (reason !== null) {
      return no(symbol, `Not sent: ${reason}`, errorText(err));
    }
    throw err;
  }
  if (outcome.ok && counts) {
    const after = loadOrdersState(ctx.stateFile);
    saveOrdersState(ctx.stateFile, { ...after, day, sentToday: (after.day === day ? after.sentToday : 0) + 1 });
  }
  return outcome;
}

async function byType(op: Op, ctx: OrderContext, account: Account, store: HoldingsStore, symbol: string | null): Promise<OrderOutcome> {
  switch (op.type) {
    case "stop.place":
      return placeStop(op, ctx, account, store, symbol);
    case "stop.replace":
    case "order.replace":
      return replace(op, ctx, account, symbol);
    case "stop.cancel":
    case "order.cancel":
      return cancel(op, ctx, account, symbol);
    case "cash.cover":
      return cover(op, ctx, account);
    case "cash.park":
      return park(op, ctx, account);
    case "order.sell":
      return sell(op, ctx, account, symbol);
    case "order.buy":
      return buy(op, ctx, account, symbol);
    default:
      return no(symbol, `${op.type} is not an order op.`);
  }
}

/**
 * Places `orders` unless a crash already did: the first client id is looked up
 * before sending, and an order Webull already has is reported as placed.
 */
async function placeOnce(ctx: OrderContext, account: Account, orders: NewOrder[], combo?: string): Promise<{ placed: OrderPlaced; already: boolean }> {
  const existing = await ctx.client.orderDetail(account.id, orders[0].client_order_id).catch(() => []);
  if (existing.some((o) => o.orderId)) {
    return { placed: { orderId: existing[0].orderId, clientOrderId: orders[0].client_order_id, comboOrderId: null }, already: true };
  }
  return { placed: await ctx.client.placeOrders(account.id, orders, combo), already: false };
}

function sentText(orders: NewOrder[], placed: OrderPlaced, already: boolean): string {
  return `${already ? "already placed (redelivered op): " : "placed: "}${orders.map(describe).join(" + ")} -> order ${placed.orderId ?? "?"}`;
}

async function placeStop(op: Op, ctx: OrderContext, account: Account, store: HoldingsStore, symbol: string | null): Promise<OrderOutcome> {
  if (symbol === null) {
    return no(null, "A stop needs target.symbol.");
  }
  const record = (store.holdings ?? []).find((h) => holdingKey(h.account, h.symbol) === holdingKey(account.label, symbol));
  if (record?.source !== "webull") {
    return no(symbol, `Not placed: ${symbol} in that account isn't kept by the Webull sync. Link or adopt it first.`);
  }
  const position = held(account, symbol);
  if (position === undefined) {
    return no(symbol, `Not placed: Webull holds no ${symbol} in that account.`);
  }
  const quantity = numField(op.params, "quantity");
  const stopRaw = numField(op.params, "stopPrice");
  const limitRaw = numField(op.params, "limitPrice");
  if (!wholeShares(quantity)) {
    return no(symbol, "Not placed: a stop is for whole shares, 1 or more.");
  }
  const free = sellable(account, symbol);
  if (quantity > free) {
    return no(symbol, `Not placed: that is more ${symbol} shares than are held and not already in another sell order.`, `quantity ${quantity}, sellable ${free}`);
  }
  if (stopRaw === null || stopRaw <= 0) {
    return no(symbol, "Not placed: the stop needs a price above 0.");
  }
  const stop = tick(stopRaw);
  if (stop >= position.lastPrice) {
    return no(symbol, `Not placed: a sell stop must be under ${symbol}'s last price, or it would trigger at once.`, `stop ${stop}, last ${position.lastPrice}`);
  }
  if (limitRaw !== null && tick(limitRaw) > stop) {
    return no(symbol, "Not placed: a stop-limit's limit must be at or under its stop.");
  }
  const order = newOrder(
    clientOrderId(op.id, "stop"),
    symbol,
    "SELL",
    limitRaw !== null ? "STOP_LOSS_LIMIT" : "STOP_LOSS",
    quantity,
    { stop, ...(limitRaw !== null ? { limit: tick(limitRaw) } : {}) },
    "GTC",
    "CORE"
  );
  const { placed, already } = await placeOnce(ctx, account, [order]);
  return ok(symbol, `Placed a stop order for ${symbol}.`, sentText([order], placed, already));
}

async function replace(op: Op, ctx: OrderContext, account: Account, symbol: string | null): Promise<OrderOutcome> {
  const { outcome, edit } = await sendReplace(op, ctx, account, symbol);
  return edit === null ? outcome : (await settleStopEdits(ctx, [{ edit, outcome }]))[0].outcome;
}

/**
 * How many times, a second apart, a stop is read back after a replace before
 * the change is judged dropped. Webull accepts a modify request and can then
 * not apply it (2026-11-27: 21 of 33 stops in one update kept their old price,
 * every replace answered with success). Its app does the same, saying "invalid
 * parameter", and the cure there is the one used here: cancel, place anew.
 */
export const STOP_CONFIRM_TRIES = 6;
const STOP_CONFIRM_POLL_MS = 1000;

/** A stop's settled result; `recreated` is the client id of a stop placed in its place. Kept off the outcome, which is published. */
interface SettledStop {
  outcome: OrderOutcome;
  recreated: string | null;
}

/** A stop replace sent to Webull and not yet seen to land. */
interface StopEdit {
  account: Account;
  /** The order as read before the change. */
  order: WebullOrder;
  quantity: number;
  stop: number;
  /** The stop-limit's limit after the change; null for a plain stop. */
  limit: number | null;
  /** Seeds the client id of a stop placed in its place, so a redelivered op can't place two. */
  seed: string;
}

function landed(o: WebullOrder | undefined, e: StopEdit): boolean {
  if (o === undefined || o.stopPrice === null) return false;
  const remaining = o.totalQuantity - o.filledQuantity;
  return (
    Math.abs(o.stopPrice - e.stop) < 1e-9 &&
    Math.abs(remaining - e.quantity) < 1e-9 &&
    (e.limit === null || (o.limitPrice !== null && Math.abs(o.limitPrice - e.limit) < 1e-9))
  );
}

/**
 * Reads each stop back until its change shows, then cancels and places anew
 * the ones whose change never did. Returns one outcome per item, in order;
 * an item's own `outcome` stands when its change landed. Never throws: some
 * stops may already have moved, and the caller reports each.
 */
async function settleStopEdits(ctx: OrderContext, items: { edit: StopEdit; outcome: OrderOutcome }[]): Promise<SettledStop[]> {
  const result: SettledStop[] = items.map((i) => ({ outcome: i.outcome, recreated: null }));
  let waiting = items.map((_, n) => n);
  let readError: string | null = null;
  const lastSeen = new Map<number, WebullOrder | undefined>();
  for (let attempt = 0; attempt < STOP_CONFIRM_TRIES && waiting.length > 0; attempt++) {
    await ctx.sleep(STOP_CONFIRM_POLL_MS);
    const byAccount = new Map<string, WebullOrder[]>();
    readError = null;
    try {
      for (const n of waiting) {
        const id = items[n].edit.account.id;
        if (!byAccount.has(id)) byAccount.set(id, await ctx.client.openOrders(id));
      }
    } catch (err) {
      readError = errorText(err);
      continue;
    }
    waiting = waiting.filter((n) => {
      const e = items[n].edit;
      const seen = byAccount.get(e.account.id)!.find((o) => o.clientOrderId === e.order.clientOrderId);
      lastSeen.set(n, seen);
      return !landed(seen, e);
    });
  }
  for (const n of waiting) {
    const { edit: e, outcome } = items[n];
    const sym = e.order.symbol;
    if (readError !== null && !lastSeen.has(n)) {
      result[n] = { outcome: no(sym, `Not changed: Webull took the ${sym} change but couldn't be read back to confirm it. Check that stop in the app.`, `${outcome.detail}; read back failed: ${readError}`), recreated: null };
      continue;
    }
    const seen = lastSeen.get(n);
    if (seen === undefined || !WORKING_STATUSES.has(seen.status)) {
      result[n] = { outcome: no(sym, `Not changed: the ${sym} stop left the open orders before its change showed. Check it in the app.`, `${outcome.detail}; no longer open`), recreated: null };
      continue;
    }
    try {
      result[n] = await recreateStop(ctx, e, outcome.detail, seen);
    } catch (err) {
      result[n] = { outcome: no(sym, `Not changed: Webull didn't apply the ${sym} change, and replacing the stop failed. Check it in the app.`, `${outcome.detail}; recreate failed: ${errorText(err)}`), recreated: null };
    }
  }
  return result;
}

/**
 * The fallback for a dropped change: cancel the stop, wait for Webull to say
 * it is cancelled, then place a new one at the new price. Places nothing until
 * the cancel is confirmed, so two sell orders never cover the same shares; a
 * stop that fills meanwhile is reported, not replaced.
 */
async function recreateStop(ctx: OrderContext, e: StopEdit, sent: string, seen: WebullOrder): Promise<SettledStop> {
  const fail = (message: string, detail: string): SettledStop => ({ outcome: no(e.order.symbol, message, detail), recreated: null });
  const sym = e.order.symbol;
  const target = e.order.clientOrderId!;
  const stopLimit = e.order.orderType === "STOP_LOSS_LIMIT";
  const limit = stopLimit ? (e.limit ?? e.order.limitPrice) : null;
  if (stopLimit && (limit === null || limit > e.stop)) {
    return fail(`Not changed: Webull didn't apply the ${sym} change, and that stop-limit can't be placed again as it is. Change it in the app.`, `${sent}; dropped, stop-limit not recreated`);
  }
  const was = `dropped (Webull still has stop ${seen.stopPrice ?? "?"} for ${seen.totalQuantity - seen.filledQuantity})`;
  await ctx.client.cancelOrder(e.account.id, target);
  let status: string | null = null;
  for (let attempt = 0; attempt < STOP_CONFIRM_TRIES; attempt++) {
    await ctx.sleep(STOP_CONFIRM_POLL_MS);
    const legs = await ctx.client.orderDetail(e.account.id, target).catch(() => []);
    status = legs[0]?.status ?? null;
    if (status !== null && !WORKING_STATUSES.has(status)) break;
  }
  if (status === "FILLED") {
    return fail(`Not changed: the ${sym} stop filled before it could be replaced.`, `${sent}; ${was}; filled while cancelling`);
  }
  if (status !== "CANCELLED") {
    return fail(`Not changed: Webull didn't apply the ${sym} change, and hasn't confirmed cancelling the old stop. Check it in the app.`, `${sent}; ${was}; cancel sent, status ${status ?? "unknown"}`);
  }
  const tif = seen.timeInForce === "DAY" ? "DAY" : "GTC";
  const order = newOrder(clientOrderId(e.seed, `restop:${target}`), sym, "SELL", stopLimit ? "STOP_LOSS_LIMIT" : "STOP_LOSS", e.quantity, { stop: e.stop, ...(limit !== null ? { limit } : {}) }, tif, "CORE");
  try {
    const { placed, already } = await placeOnce(ctx, e.account, [order]);
    return { outcome: ok(sym, `Changed the ${sym} stop.`, `${sent}; ${was}; cancelled ${target}; ${sentText([order], placed, already)}`), recreated: order.client_order_id };
  } catch (err) {
    return fail(
      `Not changed: Webull didn't apply the ${sym} change, so the old stop was cancelled, but the new one was refused. ${sym} has no stop now: set one in the app.`,
      `${sent}; ${was}; cancelled ${target}; placing ${describe(order)} failed: ${errorText(err)}`
    );
  }
}

/**
 * Validates and sends one order's replace. A stop's change comes back as an
 * edit still to confirm (settleStopEdits); anything else, or a refusal, is
 * final as returned.
 */
async function sendReplace(op: Op, ctx: OrderContext, account: Account, symbol: string | null): Promise<{ outcome: OrderOutcome; edit: StopEdit | null }> {
  const final = (outcome: OrderOutcome) => ({ outcome, edit: null });
  const target = stringField(op.target, "clientOrderId")?.trim() ?? "";
  const order = account.open.find((o) => o.clientOrderId === target);
  const name = symbol ?? order?.symbol ?? null;
  if (order === undefined) {
    return final(no(name, "Not changed: that order isn't open any more (filled, cancelled, or placed without a client id)."));
  }
  const stopOp = op.type === "stop.replace";
  const isStop = order.side === "SELL" && ["STOP_LOSS", "STOP_LOSS_LIMIT"].includes(order.orderType);
  if (stopOp !== isStop || order.orderType === "TRAILING_STOP_LOSS") {
    return final(no(order.symbol, stopOp ? "Not changed: that order isn't a sell stop." : "Not changed: use stop.replace for a stop order."));
  }
  // The guard: the order still looks the way the page showed it.
  const expectQty = numField(op.expect, "quantity");
  const expectPrice = numField(op.expect, stopOp ? "stopPrice" : "limitPrice");
  const remaining = order.totalQuantity - order.filledQuantity;
  const shown = stopOp ? order.stopPrice : order.limitPrice;
  if (expectQty === null || Math.abs(expectQty - remaining) > 1e-9 || expectPrice === null || shown === null || Math.abs(expectPrice - shown) > 1e-9) {
    return final(no(order.symbol, `Not changed: that ${order.symbol} order changed since the page loaded.`));
  }
  const quantity = numField(op.params, "quantity") ?? remaining;
  const newStop = numField(op.params, "stopPrice");
  const newLimit = numField(op.params, "limitPrice");
  if (!wholeShares(quantity)) {
    return final(no(order.symbol, "Not changed: orders here are for whole shares, 1 or more."));
  }
  if (order.side === "SELL" && quantity > sellable(account, order.symbol, order.clientOrderId ?? undefined)) {
    return final(no(order.symbol, `Not changed: that is more ${order.symbol} shares than are held and not in another sell order.`));
  }
  const position = held(account, order.symbol);
  const last = position?.lastPrice ?? (await ctx.quote(order.symbol));
  if (isStop && newStop !== null && last !== null && tick(newStop) >= last) {
    return final(no(order.symbol, `Not changed: a sell stop must stay under ${order.symbol}'s last price.`));
  }
  if (!isStop && newLimit !== null) {
    const bad = fatFinger(order.side === "BUY" ? "BUY" : "SELL", tick(newLimit), last);
    if (bad !== null) return final(no(order.symbol, bad));
  }
  const change: OrderChange = {
    client_order_id: target,
    quantity: String(quantity),
    ...(newStop !== null ? { stop_price: px(newStop) } : {}),
    ...(newLimit !== null ? { limit_price: px(newLimit) } : {}),
  };
  const placed = await ctx.client.replaceOrder(account.id, change);
  const outcome = ok(order.symbol, `Changed the ${order.symbol} order.`, `replaced ${target}: ${JSON.stringify(change)} -> order ${placed.orderId ?? order.orderId}`);
  if (!isStop) {
    return final(outcome);
  }
  const limit = newLimit !== null ? tick(newLimit) : null;
  return { outcome, edit: { account, order, quantity, stop: newStop !== null ? tick(newStop) : order.stopPrice!, limit, seed: op.id } };
}

/**
 * The most stop changes one `stops.update` takes. A change is at most ~170
 * bytes as JSON (a 40-character order id, five-letter symbol, four-digit
 * prices), so 300 stay inside the Lambda's 64 KB body limit (`MAX_BODY` in
 * infra/cloudformation.yaml) with room for the envelope. `web/app.js` holds the
 * same number as `MAX_STOP_UPDATES`, so the page refuses before spending a code.
 * Raise both limits together; a test checks the worst case still fits.
 */
export const MAX_STOP_UPDATES = 300;

interface StopChange {
  account: string;
  symbol: string;
  clientOrderId: string;
  expect: { stopPrice: number; quantity: number };
  stopPrice: number;
}

function parseStopChanges(params: unknown): StopChange[] | string {
  const raw = field(params, "changes");
  if (!Array.isArray(raw) || raw.length === 0) return "Not changed: no stop changes were sent.";
  if (raw.length > MAX_STOP_UPDATES) return `Not changed: at most ${MAX_STOP_UPDATES} stops go in one update.`;
  const out: StopChange[] = [];
  for (const c of raw) {
    const account = stringField(c, "account")?.trim() ?? "";
    const symbol = stringField(c, "symbol")?.trim().toUpperCase() ?? "";
    const clientOrderId = stringField(c, "clientOrderId")?.trim() ?? "";
    const expectStop = numField(field(c, "expect"), "stopPrice");
    const expectQty = numField(field(c, "expect"), "quantity");
    const stopPrice = numField(c, "stopPrice");
    if (!account || !symbol || !clientOrderId || expectStop === null || expectQty === null || stopPrice === null) {
      return "Not changed: a stop change was missing its account, symbol, order, expected stop or new price.";
    }
    if (!(stopPrice > 0)) return `Not changed: the new ${symbol} stop needs a price above 0.`;
    out.push({ account, symbol, clientOrderId, expect: { stopPrice: expectStop, quantity: expectQty }, stopPrice });
  }
  if (new Set(out.map((c) => `${c.account}\u0000${c.clientOrderId}`)).size !== out.length) {
    return "Not changed: the same stop appears twice.";
  }
  return out;
}

/**
 * `stops.update`: several stop.replace changes under the one code the gate
 * already spent. Each change is judged as its own stop.replace would be (the
 * order still open and still as the page showed it, under the last price), so
 * one stale stop refuses that stop alone. Never throws: some stops may already
 * have moved, and a retry would only find its code spent.
 */
async function updateStops(op: Op, ctx: OrderContext): Promise<OrderOutcome> {
  const changes = parseStopChanges(op.params);
  if (typeof changes === "string") return no(null, changes);
  const store = loadHoldingsStore(ctx.holdingsFile);
  const accounts = new Map<string, Promise<Account>>();
  const outcomes: OrderOutcome[] = [];
  const toConfirm: { edit: StopEdit; outcome: OrderOutcome; at: number }[] = [];
  for (const c of changes) {
    const accountId = ctx.accountIds.get(c.account);
    let outcome: OrderOutcome;
    if (accountId === undefined || (ctx.config.accounts !== null && !ctx.config.accounts.has(c.account))) {
      outcome = no(c.symbol, "Not changed: that account isn't one orders may be placed in.");
    } else {
      try {
        if (!accounts.has(c.account)) accounts.set(c.account, readAccount(ctx, c.account, accountId, store));
        const account = await accounts.get(c.account)!;
        const sub: Op = {
          ...op,
          type: "stop.replace",
          target: { account: c.account, symbol: c.symbol, clientOrderId: c.clientOrderId },
          expect: c.expect,
          params: { stopPrice: c.stopPrice },
        };
        const sent = await sendReplace(sub, ctx, account, c.symbol);
        outcome = sent.outcome;
        // Every replace goes out first; they are read back together below, so a
        // long update waits once for Webull rather than once per stop.
        if (sent.edit !== null) toConfirm.push({ edit: sent.edit, outcome, at: outcomes.length });
      } catch (err) {
        outcome = no(c.symbol, `Not changed: ${webullFailure(err) ?? "Webull couldn't be reached. Try it again."}`, errorText(err));
        // A failed read stays failed for the rest of this account's changes.
      }
    }
    outcomes.push(outcome);
  }
  const recreated: string[] = [];
  const settled = await settleStopEdits(ctx, toConfirm);
  settled.forEach((s, n) => {
    outcomes[toConfirm[n].at] = s.outcome;
    if (s.recreated !== null) recreated.push(s.outcome.symbol ?? "");
  });
  const moved: string[] = [];
  // By reason, so one cause (a dead login) is said once, not once per stop.
  const refused = new Map<string, string[]>();
  const details: string[] = [];
  changes.forEach((c, n) => {
    const outcome = outcomes[n];
    if (outcome.ok) {
      moved.push(c.symbol);
    } else {
      const reason = outcome.message.replace(/^Not changed: /, "").replace(/\.$/, "");
      refused.set(reason, [...(refused.get(reason) ?? []), c.symbol]);
    }
    details.push(`${c.account} ${c.symbol}: ${outcome.detail}`);
  });
  const parts = [
    moved.length > 0 ? `Moved ${moved.length === 1 ? "the stop" : "the stops"}: ${moved.join(", ")}.` : "No stops were moved.",
    recreated.length > 0 ? `Webull didn't apply the change to ${recreated.join(", ")}, so ${recreated.length === 1 ? "that stop was" : "those stops were"} cancelled and placed again.` : "",
    refused.size > 0 ? `Not moved: ${[...refused].map(([reason, symbols]) => `${symbols.join(", ")} (${reason})`).join("; ")}.` : "",
  ].filter(Boolean);
  const message = parts.join(" ");
  return moved.length > 0 ? ok(null, message, details.join("\n")) : no(null, message, details.join("\n"));
}

async function cancel(op: Op, ctx: OrderContext, account: Account, symbol: string | null): Promise<OrderOutcome> {
  const target = stringField(op.target, "clientOrderId")?.trim() ?? "";
  const order = account.open.find((o) => o.clientOrderId === target);
  if (order === undefined) {
    return no(symbol, "Not cancelled: that order isn't open any more.");
  }
  if (op.type === "stop.cancel") {
    const expectPrice = numField(op.expect, "stopPrice");
    if (expectPrice === null || order.stopPrice === null || Math.abs(expectPrice - order.stopPrice) > 1e-9) {
      return no(order.symbol, `Not cancelled: that ${order.symbol} stop changed since the page loaded.`);
    }
  }
  await ctx.client.cancelOrder(account.id, target);
  return ok(order.symbol, `Cancelled the ${order.symbol} order.`, `cancelled ${target} (order ${order.orderId}: ${order.side.toLowerCase()} ${order.totalQuantity - order.filledQuantity} ${order.orderType.toLowerCase()})`);
}

/** Null when the limit is sane; otherwise why not. With no last price, nothing to judge against. */
function fatFinger(side: "BUY" | "SELL", limit: number, last: number | null): string | null {
  if (!(limit > 0)) return "Not sent: the limit price must be above 0.";
  if (last === null || !(last > 0)) return null;
  if (side === "BUY" && limit > last * (1 + FAT_FINGER)) return `Not sent: a buy limit more than ${FAT_FINGER * 100}% over the last price looks like a typo.`;
  if (side === "SELL" && limit < last * (1 - FAT_FINGER)) return `Not sent: a sell limit more than ${FAT_FINGER * 100}% under the last price looks like a typo.`;
  return null;
}

/** "Sell BIL to cover": exactly enough whole BIL shares to bring a margin account's negative cash back to zero. */
async function cover(op: Op, ctx: OrderContext, account: Account): Promise<OrderOutcome> {
  if (account.type !== "MARGIN") {
    return no(null, "Not sent: only a margin account borrows, so only one needs covering.");
  }
  const cash = account.balance.cash;
  if (!(cash < 0)) {
    return no(null, "Not sent: cash isn't negative now, so there is nothing to cover.");
  }
  const bil = parking(ctx, account);
  if (bil === undefined) {
    return no(null, "Not sent: the account holds no cash equivalent to sell.");
  }
  if (account.open.some((o) => o.symbol === bil.symbol && o.side === "SELL")) {
    return no(bil.symbol, `Not sent: a ${bil.symbol} sell order is already working.`);
  }
  const session = await bilSession(ctx);
  if (session === null) {
    return no(bil.symbol, "Not sent: the market is closed, extended hours included.");
  }
  const quoted = await bilPrice(ctx, bil.symbol, "SELL", bil.lastPrice, session);
  if ("why" in quoted) {
    return no(bil.symbol, `Not sent: there is no usable ${bil.symbol} bid to sell at: ${quoted.why}.`, quoted.detail);
  }
  const bid = quoted.price;
  const quantity = Math.min(Math.ceil(-cash / bid), Math.floor(bil.quantity + 1e-9));
  const order = newOrder(clientOrderId(op.id, "cover"), bil.symbol, "SELL", "LIMIT", quantity, { limit: bid }, "DAY", session);
  const { placed, already } = await placeOnce(ctx, account, [order]);
  const short = quantity * bid < -cash ? ` That is all of it, and still short ${(-cash - quantity * bid).toFixed(2)}.` : "";
  return ok(bil.symbol, `Selling ${bil.symbol} to cover the margin debit.`, `${sentText([order], placed, already)}; cash ${cash}.${short}`);
}

/**
 * "Move to BIL": as many whole shares of the cash equivalent as the cash buys
 * at the ask, less what working buy orders already have. Never borrows: whole
 * shares at the ask fit inside the cash. ORDERS_MAX_VALUE does not apply (the
 * user's call, 2026-11-11): the cash is the limit, and capping it left cash
 * unparked that the button then offered to park in a second order.
 */
async function park(op: Op, ctx: OrderContext, account: Account): Promise<OrderOutcome> {
  const symbol = parking(ctx, account)?.symbol ?? ctx.cashEquivalents[0];
  if (symbol === undefined) {
    return no(null, "Not sent: no cash equivalent is configured (cashEquivalents).");
  }
  if (account.open.some((o) => o.symbol === symbol && o.side === "BUY")) {
    return no(symbol, `Not sent: a ${symbol} buy order is already working.`);
  }
  const session = await bilSession(ctx);
  if (session === null) {
    return no(symbol, "Not sent: the market is closed, extended hours included.");
  }
  const quoted = await bilPrice(ctx, symbol, "BUY", held(account, symbol)?.lastPrice ?? null, session);
  if ("why" in quoted) {
    return no(symbol, `Not sent: there is no usable ${symbol} ask to buy at: ${quoted.why}.`, quoted.detail);
  }
  const ask = quoted.price;
  const committed = account.open
    .filter((o) => o.side === "BUY")
    .reduce((sum, o) => sum + Math.max(0, o.totalQuantity - o.filledQuantity) * (o.limitPrice ?? 0), 0);
  const spare = account.balance.cash - committed;
  const quantity = Math.floor(spare / ask + 1e-9);
  if (quantity < 1) {
    return no(symbol, `Not sent: the spare cash doesn't buy a whole ${symbol} share.`, `cash ${account.balance.cash}, in buy orders ${committed.toFixed(2)}, ask ${ask}`);
  }
  const order = newOrder(clientOrderId(op.id, "park"), symbol, "BUY", "LIMIT", quantity, { limit: ask }, "DAY", session);
  const { placed, already } = await placeOnce(ctx, account, [order]);
  return ok(symbol, `Buying ${symbol} with the spare cash.`,`${sentText([order], placed, already)}; cash ${account.balance.cash}, in buy orders ${committed.toFixed(2)}`);
}

async function sell(op: Op, ctx: OrderContext, account: Account, symbol: string | null): Promise<OrderOutcome> {
  if (symbol === null) {
    return no(null, "A sell needs target.symbol.");
  }
  const position = held(account, symbol);
  if (position === undefined) {
    return no(symbol, `Not sent: Webull holds no ${symbol} in that account.`);
  }
  const quantity = numField(op.params, "quantity");
  const limitRaw = numField(op.params, "limitPrice");
  if (!wholeShares(quantity)) {
    return no(symbol, "Not sent: orders here are for whole shares, 1 or more.");
  }
  if (quantity > sellable(account, symbol)) {
    return no(symbol, `Not sent: that is more ${symbol} shares than are held and not already in another sell order.`);
  }
  if (limitRaw === null) {
    return no(symbol, "Not sent: a sell needs a limit price (no market orders).");
  }
  const limit = tick(limitRaw);
  const bad = fatFinger("SELL", limit, position.lastPrice);
  if (bad !== null) return no(symbol, bad);
  const { tif, session } = timing(op.params);
  const order = newOrder(clientOrderId(op.id, "sell"), symbol, "SELL", "LIMIT", quantity, { limit }, tif, session);
  const { placed, already } = await placeOnce(ctx, account, [order]);
  return ok(symbol, `Placed a sell order for ${symbol}.`, sentText([order], placed, already));
}

function timing(params: unknown): { tif: "DAY" | "GTC"; session: "CORE" | "ALL" } {
  return { tif: field(params, "timeInForce") === "GTC" ? "GTC" : "DAY", session: field(params, "session") === "ALL" ? "ALL" : "CORE" };
}

/**
 * A limit buy, never on margin. Its cost (Webull's preview) must fit under
 * ORDERS_MAX_VALUE and inside cash + BIL. When cash alone is short, Fund from
 * BIL sells the difference first: alongside the buy in a margin account (both
 * settle T+1, so nothing is borrowed at settlement), and before it in a cash
 * account (the Roth), whose buy waits for the sale to fill or isn't placed.
 */
async function buy(op: Op, ctx: OrderContext, account: Account, symbol: string | null): Promise<OrderOutcome> {
  if (symbol === null) {
    return no(null, "A buy needs target.symbol.");
  }
  const quantity = numField(op.params, "quantity");
  const limitRaw = numField(op.params, "limitPrice");
  const stopRaw = numField(op.params, "stopPrice");
  if (!wholeShares(quantity)) {
    return no(symbol, "Not sent: orders here are for whole shares, 1 or more.");
  }
  if (limitRaw === null) {
    return no(symbol, "Not sent: a buy needs a limit price (no market orders).");
  }
  const limit = tick(limitRaw);
  const last = held(account, symbol)?.lastPrice ?? (await ctx.quote(symbol));
  if (last === null) {
    return no(symbol, `Not sent: there is no price for ${symbol} to check the limit against.`);
  }
  const bad = fatFinger("BUY", limit, last);
  if (bad !== null) return no(symbol, bad);
  if (stopRaw !== null && !(tick(stopRaw) < limit)) {
    return no(symbol, "Not sent: the stop must be under the buy's limit.");
  }
  // "Apply it to the whole position": the account's one stop on the symbol is
  // moved and grown once the buy fills, rather than a second stop placed.
  const whole = stopRaw !== null && field(op.params, "stopWhole") === true;
  let replacing: WebullOrder | null = null;
  if (whole) {
    const stops = account.open.filter((o) => o.symbol === symbol && o.side === "SELL" && ["STOP_LOSS", "STOP_LOSS_LIMIT"].includes(o.orderType));
    if (stops.length !== 1 || stops[0].clientOrderId === null) {
      return no(symbol, `Not sent: applying the stop to the whole position needs exactly one ${symbol} stop in that account that equity-watch can change.`, `stops: ${stops.length}`);
    }
    replacing = stops[0];
  }
  const { tif, session } = timing(op.params);
  const main = newOrder(clientOrderId(op.id, "buy"), symbol, "BUY", "LIMIT", quantity, { limit }, tif, session);

  const preview = await ctx.client.previewOrder(account.id, main);
  const cost = Number.isFinite(preview.estimatedCost) && preview.estimatedCost > 0 ? preview.estimatedCost : quantity * limit;
  if (cost > ctx.config.maxValue) {
    return no(symbol, "Not sent: it costs more than the largest order allowed (ORDERS_MAX_VALUE).", `cost ${cost.toFixed(2)}, limit ${ctx.config.maxValue}`);
  }
  const cash = Math.max(0, account.balance.cash);
  const shortfall = cost - cash;
  const bil = parking(ctx, account);
  let funding = "";
  if (shortfall > 0) {
    const bilValue = bil === undefined ? 0 : Math.floor(bil.quantity + 1e-9) * bil.lastPrice;
    if (shortfall > bilValue) {
      return no(symbol, "Not sent: it costs more than the account's cash and BIL together, and orders here never borrow.", `cost ${cost.toFixed(2)}, cash ${cash}, BIL ${bilValue.toFixed(2)}`);
    }
    if (field(op.params, "fundFromBil") !== true) {
      return no(symbol, "Not sent: it costs more than the cash on hand. Tick Fund from BIL to sell the difference first.", `cost ${cost.toFixed(2)}, cash ${cash}`);
    }
    if (account.open.some((o) => o.symbol === bil!.symbol && o.side === "SELL")) {
      return no(symbol, `Not sent: a ${bil!.symbol} sell order is already working; let it finish first.`);
    }
    // Closed (a buy queued for the open): sent for the regular session, as the buy is.
    const session = (await bilSession(ctx)) ?? "CORE";
    const quoted = await bilPrice(ctx, bil!.symbol, "SELL", bil!.lastPrice, session);
    if ("why" in quoted) {
      return no(symbol, `Not sent: there is no usable ${bil!.symbol} bid to sell at, so it can't be funded: ${quoted.why}.`, quoted.detail);
    }
    const bid = quoted.price;
    const bilShares = Math.min(Math.ceil(shortfall / bid), Math.floor(bil!.quantity + 1e-9));
    if (bilShares * bid < shortfall) {
      return no(symbol, "Not sent: it costs more than the account's cash and BIL together, and orders here never borrow.", `cost ${cost.toFixed(2)}, cash ${cash}, BIL at the bid ${(bilShares * bid).toFixed(2)}`);
    }
    const sale = newOrder(clientOrderId(op.id, "fund"), bil!.symbol, "SELL", "LIMIT", bilShares, { limit: bid }, "DAY", session);
    const sold = await placeOnce(ctx, account, [sale]);
    funding = `${sentText([sale], sold.placed, sold.already)}; `;
    if (account.type !== "MARGIN") {
      const filled = await waitForFill(ctx, account, sale.client_order_id);
      if (!filled) {
        await ctx.client.cancelOrder(account.id, sale.client_order_id).catch(() => undefined);
        return no(symbol, `Not sent: the BIL sale funding it didn't fill in time, so it was cancelled and nothing was bought.`, `${funding}not filled in ${FUNDING_WAIT_MS / 1000}s; cancelled`);
      }
      funding += "filled; ";
    }
  }

  const { placed, already } = await placeOnce(ctx, account, [main]);
  let then = "";
  if (stopRaw !== null) {
    // Separate orders, never a combo: the stop goes out once shares are held.
    addFollowUp(ctx, {
      id: op.id,
      account: account.label,
      symbol,
      buyClientOrderId: main.client_order_id,
      stopPrice: tick(stopRaw),
      replaceClientOrderId: replacing?.clientOrderId ?? null,
      stopClientOrderId: null,
      covered: 0,
      createdAt: ctx.now().toISOString(),
    });
    then = replacing !== null ? `; its ${symbol} stop moves to cover the whole position once it fills` : "; its stop goes on once it fills";
  }
  return ok(
    symbol,
    `Placed a buy order for ${symbol}${then}.`,
    `${funding}${sentText([main], placed, already)}; est. cost ${cost.toFixed(2)}${stopRaw !== null ? `; stop ${tick(stopRaw)}${replacing !== null ? ` replacing ${replacing.clientOrderId} (stop ${replacing.stopPrice} on ${replacing.totalQuantity - replacing.filledQuantity})` : ""} after the fill` : ""}`
  );
}

/** Records a follow-up once: a redelivered op finds it already there. */
function addFollowUp(ctx: OrderContext, f: StopFollowUp): void {
  const state = loadOrdersState(ctx.stateFile);
  const pending = state.followUps ?? [];
  if (!pending.some((p) => p.id === f.id)) {
    saveOrdersState(ctx.stateFile, { ...state, followUps: [...pending, f] });
  }
}

/** A follow-up's result, for the orders log and status document. */
export interface FollowUpOutcome extends OrderOutcome {
  id: string;
  account: string;
}

/** A follow-up whose buy is still unknown to Webull this long after it was queued is dropped. */
export const FOLLOW_UP_DAYS = 70;

/**
 * Sets the stops buys are waiting on. For each pending follow-up, reads its
 * buy; when more whole shares have filled than are under the stop, places
 * the stop (or grows the one it placed), or moves the one existing stop to the
 * new price over every whole share held. A buy that ends drops its follow-up.
 * Returns what it did, for the log. A Webull failure leaves the follow-up for
 * the next pass.
 */
export async function settleFollowUps(ctx: OrderContext): Promise<FollowUpOutcome[]> {
  const pending = loadOrdersState(ctx.stateFile).followUps ?? [];
  if (pending.length === 0) {
    return [];
  }
  const store = loadHoldingsStore(ctx.holdingsFile);
  const out: FollowUpOutcome[] = [];
  const keep: StopFollowUp[] = [];
  const done = new Set<string>();
  for (const f of pending) {
    const say = (ok: boolean, message: string, detail = ""): FollowUpOutcome => ({ id: f.id, account: f.account, symbol: f.symbol, alertId: null, ok, message, detail: detail || message });
    const accountId = ctx.accountIds.get(f.account);
    if (accountId === undefined) {
      out.push(say(false, `No stop set for ${f.symbol}: that account isn't mapped any more.`));
      done.add(f.id);
      continue;
    }
    try {
      const legs = await ctx.client.orderDetail(accountId, f.buyClientOrderId);
      const buyLeg = legs.find((o) => o.side === "BUY") ?? legs[0];
      if (buyLeg === undefined) {
        throw new Error("no such order yet");
      }
      const filled = Math.floor(buyLeg.filledQuantity + 1e-9);
      let next: StopFollowUp | null = f;
      if (filled > f.covered) {
        const result = await applyFollowUp(ctx, f, accountId, store, filled);
        out.push({ ...say(result.ok, result.message, result.detail) });
        next = result.next;
        if (!result.ok && next !== null) {
          // A stop change that didn't land: kept for the next pass, even once the buy is done.
          keep.push(next);
          continue;
        }
      }
      if (next !== null && WORKING_STATUSES.has(buyLeg.status)) {
        keep.push(next);
        continue;
      }
      if (next !== null && next.covered === 0) {
        out.push(say(true, `The ${f.symbol} buy ended without filling, so no stop was set.`, `buy ${f.buyClientOrderId} ${buyLeg.status}`));
      }
      done.add(f.id);
    } catch (err) {
      if (ctx.now().getTime() - Date.parse(f.createdAt) > FOLLOW_UP_DAYS * 86_400_000) {
        out.push(say(false, `No stop set for ${f.symbol}: its buy couldn't be read for ${FOLLOW_UP_DAYS} days.`, String(err)));
        done.add(f.id);
      } else {
        keep.push(f);
      }
    }
  }
  // Re-read before saving: a buy applied meanwhile may have added one.
  const latest = loadOrdersState(ctx.stateFile);
  const kept = new Map(keep.map((f) => [f.id, f]));
  const followUps = (latest.followUps ?? []).filter((f) => !done.has(f.id)).map((f) => kept.get(f.id) ?? f);
  saveOrdersState(ctx.stateFile, { ...latest, followUps });
  return out;
}

async function applyFollowUp(
  ctx: OrderContext,
  f: StopFollowUp,
  accountId: string,
  store: HoldingsStore,
  filled: number
): Promise<{ ok: boolean; message: string; detail: string; next: StopFollowUp | null }> {
  const account = await readAccount(ctx, f.account, accountId, store);
  const last = held(account, f.symbol)?.lastPrice ?? (await ctx.quote(f.symbol));
  if (last !== null && f.stopPrice >= last) {
    return { ok: false, message: `No stop set for ${f.symbol}: the price is at or under the stop now, so it would sell at once. Set one by hand.`, detail: `stop ${f.stopPrice}, last ${last}`, next: null };
  }
  // The stop to change: the one this follow-up placed, else the one it was asked to move, if that is still open.
  const target = [f.stopClientOrderId, f.replaceClientOrderId].find((id) => id !== null && account.open.some((o) => o.clientOrderId === id)) ?? null;
  const free = sellable(account, f.symbol, target ?? undefined);
  // Whole position: every whole share not in another sell. Otherwise the bought shares.
  const quantity = f.replaceClientOrderId !== null ? free : Math.min(filled, free);
  if (quantity < 1) {
    return { ok: false, message: `No stop set for ${f.symbol}: no whole shares are free of other sell orders.`, detail: `filled ${filled}, free ${free}`, next: null };
  }
  const next = { ...f, covered: filled };
  if (target !== null) {
    const order = account.open.find((o) => o.clientOrderId === target)!;
    const change: OrderChange = { client_order_id: target, quantity: String(quantity), stop_price: px(f.stopPrice) };
    await ctx.client.replaceOrder(account.id, change);
    const moved = target === f.replaceClientOrderId;
    const sent = ok(f.symbol, moved ? `Moved the ${f.symbol} stop to cover the whole position.` : `Grew the ${f.symbol} stop with the buy's fills.`, `replaced ${target}: ${JSON.stringify(change)}`);
    const edit: StopEdit = { account, order, quantity, stop: tick(f.stopPrice), limit: null, seed: `${f.id}:${filled}` };
    const [settled] = await settleStopEdits(ctx, [{ edit, outcome: sent }]);
    if (!settled.outcome.ok) {
      // Not covered yet: the next pass tries again. Except with the old stop
      // cancelled and the new one refused: the message says to set one by hand,
      // and a retry would find this follow-up's own stop id already used.
      const gone = settled.outcome.message.includes("has no stop now");
      return { ok: false, message: settled.outcome.message, detail: settled.outcome.detail, next: gone ? null : f };
    }
    return { ok: true, message: sent.message, detail: settled.outcome.detail, next: settled.recreated !== null ? { ...next, stopClientOrderId: settled.recreated } : next };
  }
  const order = newOrder(clientOrderId(f.id, "stop"), f.symbol, "SELL", "STOP_LOSS", quantity, { stop: f.stopPrice }, "GTC", "CORE");
  const { placed, already } = await placeOnce(ctx, account, [order]);
  const gone = f.replaceClientOrderId !== null ? ` The stop it was to move is gone, so this one covers the whole position.` : "";
  return { ok: true, message: `Placed a stop order for ${f.symbol}.${gone}`, detail: sentText([order], placed, already), next: { ...next, stopClientOrderId: order.client_order_id } };
}

async function waitForFill(ctx: OrderContext, account: Account, clientOrderIdValue: string): Promise<boolean> {
  const deadline = ctx.now().getTime() + FUNDING_WAIT_MS;
  while (ctx.now().getTime() < deadline) {
    await ctx.sleep(FUNDING_POLL_MS);
    const legs = await ctx.client.orderDetail(account.id, clientOrderIdValue).catch(() => []);
    const status = legs[0]?.status;
    if (status === "FILLED") return true;
    if (status === "CANCELLED" || status === "FAILED") return false;
  }
  return false;
}

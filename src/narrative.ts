/**
 * Plain-English explanations of what happened, for a glanceable display.
 *
 * Two levels:
 *   - `triggerHeadline` - one line per trigger ("TGT crossed above 50 on
 *     volume", "Holding MKS crossed below 110, then climbed back above
 *     it the same day"), which is what a small always-on dashboard shows
 *     instead of a row of numbers.
 *   - `tickerStory` - the chronological thread for one ticker across repeated
 *     triggers and the re-levels between them, so a name you've been chasing
 *     up reads as one narrative rather than five disconnected events.
 *
 * Deliberately template-based, not model-generated. These lines describe
 * money decisions and get rendered unattended on a device with no way to
 * check them, so they must be reproducible, free, instant, and incapable of
 * inventing a fact that isn't in the verdict. Everything stated here is read
 * directly off a RevisitEntry's recorded signals and follow-ups.
 *
 * No "support" or "resistance": those name levels the market has tested
 * repeatedly, and an alert level is just a number someone picked. Every line
 * says what price did relative to the alert's level, and names the level.
 *
 * Written for e-ink: short lines, no colour, no emoji, no box-drawing, and
 * nothing that depends on a monospace grid to parse.
 */

import type { CrossDirection } from "./alerts/models.js";
import { endedOnFiredSide, entryDirection, otherSide, reversalOf, sideOf, tradingDaysAfter } from "./alerts/reversion.js";
import type { RevisitEntry } from "./alerts/revisit.js";
import type { BuySummary, HoldingEvent, SaleSummary } from "./holdings/models.js";
import { maLabel } from "./indicators/movingAverage.js";
import { describeSession, type Session } from "./marketHours.js";

export interface NarrativeContext {
  /** Symbols currently held, so a trigger on a position reads differently. */
  heldSymbols: Set<string>;
  /**
   * Lots bought and removed (`holdingHistory`), so a story can set the
   * position against the alerts. Absent means the story tells alerts only.
   */
  holdingEvents?: HoldingEvent[];
}

function pct(n: number): string {
  return `${Math.abs(n) < 10 ? Math.abs(n).toFixed(1) : Math.round(Math.abs(n))}%`;
}

/** Trading days after the fire, as words: "the same day", "the next day", "2 days later". */
export function dayPhrase(days: number): string {
  return days === 0 ? "the same day" : days === 1 ? "the next day" : `${days} days later`;
}

/**
 * The core phrase: what the price did against the level, qualified by how well
 * the verdict confirmed it. Claims about holding are only made where the
 * verdict supports them, and NO_CLOSE_CONFIRM never reads as a completed move.
 *
 * With a recorded reversal, hold claims are left to the reversal clause, which
 * says exactly when price went back rather than restating it vaguely.
 */
function movePhrase(entry: RevisitEntry, dir: CrossDirection | null, reversed: boolean): string {
  const verdict = entry.signals?.verdict ?? null;
  const volumeConfirmed = (entry.signals?.volumeScore ?? 0) >= 0.5;
  // A trailing alert's stored level is where it started, not what it fired at.
  const trailing = entry.kind === "trailing";
  const base = trailing
    ? `hit its trailing trigger at ${entry.triggerPrice}`
    : dir === null || entry.levelAtTrigger === null
      ? "crossed its level"
      : `crossed ${sideOf(dir)} ${entry.levelAtTrigger}`;
  const extreme = dir === "down" ? "low" : "high";
  const closedPast = trailing || dir === null ? "closed past it" : `closed ${sideOf(dir)} it`;

  // Both verdicts guarantee a close past the level on confirmed volume, and
  // nothing more about holding: CONFIRMED_BREAKOUT includes "too soon to tell",
  // and WATCH means volume faded *or* it failed to hold, without recording which.
  switch (verdict) {
    case "CONFIRMED_BREAKOUT":
      return `${base} and ${closedPast} on volume`;
    case "WATCH":
      return `${base} and ${closedPast} on volume${reversed ? "" : ", but volume faded or it didn't hold"}`;
    case "WATCH_WEAK":
      return volumeConfirmed ? `${base} on volume, well short of its recent ${extreme}` : `${base} on thin volume`;
    case "NO_CLOSE_CONFIRM":
      return trailing || dir === null
        ? `${base} intraday but didn't close past it`
        : `${base} intraday but closed back ${otherSide(dir)}`;
    case "NO":
      return `${base} with nothing confirming it`;
    default:
      return volumeConfirmed ? `${base} on rising volume` : base;
  }
}

/** A follow-up count at or above this reads as a count rather than a sequence. */
const MANY_CROSSINGS = 3;

/**
 * What price did at the level after the fire: when it went back, and whether
 * it returned. Null when nothing reversed it.
 */
function reversalClause(entry: RevisitEntry, dir: CrossDirection | null): string | null {
  const reversal = reversalOf(entry);
  if (reversal === null || dir === null) {
    return null;
  }
  const firedAt = new Date(entry.triggeredAt);
  const followUps = entry.followUps ?? [];
  const reversalDays = tradingDaysAfter(firedAt, new Date(reversal.at));
  const wentBack = `${dir === "up" ? "fell" : "climbed"} back ${otherSide(dir)} it`;
  // NO_CLOSE_CONFIRM already says it closed back past the level that day.
  const implied = entry.signals?.verdict === "NO_CLOSE_CONFIRM" && reversalDays === 0;

  if (followUps.length >= MANY_CROSSINGS) {
    const ending = `ending ${endedOnFiredSide(entry) ? sideOf(dir) : otherSide(dir)} it`;
    return implied
      ? `then crossed it ${followUps.length - 1} more times, ${ending}`
      : `then ${wentBack} ${dayPhrase(reversalDays)}, crossing it ${followUps.length} times in all, ${ending}`;
  }

  const after = followUps.slice(followUps.indexOf(reversal) + 1);
  const returned = after.find((f) => f.direction === dir);
  const cameBack =
    returned === undefined
      ? null
      : `${dir === "up" ? "climbed" : "fell"} back ${sideOf(dir)} it ${dayPhrase(tradingDaysAfter(firedAt, new Date(returned.at)))}`;

  if (implied) {
    return cameBack === null ? null : `then ${cameBack}`;
  }
  return `then ${wentBack} ${dayPhrase(reversalDays)}${cameBack === null ? "" : ` and ${cameBack}`}`;
}

/**
 * When the volume came after the price event (RevisitEntry.priceMet), say so:
 * the fire is dated by the volume, and without this the line would read as
 * though price crossed that day.
 */
function volumeFollowedClause(entry: RevisitEntry): string | null {
  if (entry.priceMet === undefined) {
    return null;
  }
  const days = tradingDaysAfter(new Date(entry.priceMet.at), new Date(entry.triggeredAt));
  return `with volume following ${days === 0 ? "later that day" : dayPhrase(days)}`;
}

/** One line describing a single trigger. */
export function triggerHeadline(entry: RevisitEntry, ctx: NarrativeContext): string {
  const held = ctx.heldSymbols.has(entry.symbol.toUpperCase());
  const subject = held ? `Holding ${entry.symbol}` : entry.symbol;

  // Raised by a stop sale (stopOuts.ts). No price: with the time it would
  // give the stop away, and this line is published.
  if (entry.reason === "stopped") {
    return held ? `A stop sold part of ${entry.symbol}` : `Stopped out of ${entry.symbol}`;
  }

  if (entry.kind === "volume") {
    return `${subject} traded unusual volume`;
  }

  // Raised by the queue rules (queueRules.ts), not fired: say what was noticed,
  // in the numbers recorded when it was, so the line doesn't move with price.
  if (entry.reason === "drift") {
    const dir = entry.direction ?? "up";
    const size = entry.drift === undefined ? null : entry.drift.atrs === undefined ? pct(entry.drift.pct) : `${entry.drift.atrs} ATRs (${pct(entry.drift.pct)})`;
    const how = size === null ? otherSide(dir) : `${size} ${otherSide(dir)}`;
    const quiet = entry.drift ? `, no fire since ${shortDate(entry.drift.quietSince)}` : "";
    return `${subject} drifted ${how} its ${entry.levelAtTrigger ?? "alert"} level, which waits for a cross ${sideOf(dir)}${quiet}`;
  }

  const session = entry.session ?? null;
  const sessionSuffix = session !== null && session !== "regular" ? `in ${describeSession(session)}` : null;

  // Moving-average triggers say exactly what was recorded - which average and
  // whether price crossed or touched it - and nothing about breakout quality,
  // which was never judged for them.
  if (entry.ma !== undefined) {
    const label = maLabel(entry.ma);
    const from = entry.ma.approachedFrom === null ? "" : ` from ${entry.ma.approachedFrom}`;
    const phrase =
      entry.ma.event === "touch"
        ? `touched its ${label}${from}`
        : entry.ma.event === "cross_up"
          ? `crossed above its ${label}`
          : `crossed below its ${label}`;
    const followed = volumeFollowedClause(entry);
    return [`${subject} ${phrase}`, sessionSuffix, followed].filter((x) => x !== null).join(", ");
  }

  const dir = entryDirection(entry);
  const reversal = reversalClause(entry, dir);
  const parts = [`${subject} ${movePhrase(entry, dir, reversalOf(entry) !== null)}`];
  // The session belongs to the fire, so it sits next to it rather than after
  // a reversal that may have happened on another day.
  if (sessionSuffix !== null) {
    parts.push(sessionSuffix);
  }
  const followed = volumeFollowedClause(entry);
  if (followed !== null) {
    parts.push(followed);
  }
  if (reversal !== null) {
    parts.push(reversal);
  }

  const move = entry.signals?.pctMovePastLevel ?? null;
  if (move !== null && Math.abs(move) >= 1) {
    parts.push(move >= 0 ? `now ${pct(move)} above it` : `now ${pct(move)} below it`);
  }

  return parts.join(", ");
}

/** A watch this long with this little movement is worth mentioning as dead weight. */
const QUIET_AFTER_DAYS = 45;
const QUIET_WITHIN_PCT = 5;

function monthYear(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "America/New_York" });
}

function fullDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "2-digit",
    day: "2-digit",
    year: "2-digit",
    timeZone: "America/New_York",
  });
}

function daysSince(iso: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 86_400_000));
}

/**
 * How the name has done since you started watching it, as opposed to since it
 * fired. Answers "was this worth watching at all", which the trigger itself
 * can't say.
 */
export function sinceWatchingNote(
  watchingSince: string | null,
  priceAtWatchStart: number | null,
  currentPrice: number | null,
  approximate: boolean
): string | null {
  if (watchingSince === null) {
    return null;
  }
  // An imported alert's start date is a lower bound, so it reads as "or
  // earlier" rather than asserting a date the export never carried.
  const when = approximate ? `${monthYear(watchingSince)} or earlier` : monthYear(watchingSince);
  if (priceAtWatchStart === null || currentPrice === null || priceAtWatchStart <= 0) {
    return `Watching since ${when}.`;
  }
  const move = ((currentPrice - priceAtWatchStart) / priceAtWatchStart) * 100;
  if (Math.abs(move) < 1) {
    return `Flat since you started watching it, ${when}.`;
  }
  return `${move >= 0 ? "Up" : "Down"} ${pct(move)} since you started watching it, ${when}.`;
}

/**
 * The other half of the same question: a name being watched a long time that
 * has never fired and has barely moved is a slot you could spend elsewhere.
 * Returns null unless it genuinely qualifies, so it stays a signal.
 */
export function quietWatchNote(
  opts: {
    symbol: string;
    /** When you first became interested - may predate this system entirely. */
    watchingSince: string;
    watchingSinceApprox: boolean;
    /** When THIS system started watching. Dormancy is measured from here. */
    observedSince: string;
    priceAtWatchStart: number | null;
    currentPrice: number | null;
    triggerCount: number;
  },
  now: Date
): string | null {
  if (opts.triggerCount > 0) {
    return null;
  }
  // Dormancy is measured from when this system started watching, not from the
  // backdated interest date. An imported alert's watchingSince is the date it
  // last fired *in TradingView*, so measuring from there would let us announce
  // that a name has "never fired" on the strength of the very trigger that
  // supplied the date.
  const days = daysSince(opts.observedSince, now);
  if (days < QUIET_AFTER_DAYS) {
    return null;
  }
  const started = `${opts.watchingSinceApprox ? "at least since " : ""}${fullDate(opts.watchingSince)}`;
  const quiet = `nothing in ${days}d`;
  if (opts.priceAtWatchStart === null || opts.currentPrice === null || opts.priceAtWatchStart <= 0) {
    return `${opts.symbol}: watching ${started}, ${quiet}.`;
  }
  const move = ((opts.currentPrice - opts.priceAtWatchStart) / opts.priceAtWatchStart) * 100;
  if (Math.abs(move) > QUIET_WITHIN_PCT) {
    // It moved; it just hasn't crossed the level. That's a working alert, not a quiet one.
    return null;
  }
  return `${opts.symbol}: watching ${started}, ${quiet}, ${move >= 0 ? "up" : "down"} only ${pct(move)} since.`;
}

/** The action the entry is waiting on, as a sentence rather than a field. */
/**
 * What this fire is waiting on.
 *
 * `currentLevel` is the alert's level now, when it has one and it cannot move
 * on its own (a static alert). Both sentences below are measured from
 * `levelAtTrigger`, so once the alert has been re-levelled "still stands" is
 * simply false and a suggestion computed against the old level is advice about
 * a level that no longer exists. Say nothing instead; the row's `updates`
 * reports the move.
 */
export function triggerAction(entry: RevisitEntry, currentLevel: number | null = null): string | null {
  if (entry.status === "dismissed") {
    return null;
  }
  if (currentLevel !== null && entry.levelAtTrigger !== null && currentLevel !== entry.levelAtTrigger) {
    return null;
  }
  if (entry.reason === "drift") {
    return "Relevel it nearer the price, the other way, or replace it with a trailing alert.";
  }
  if (entry.reason === "stopped") {
    return "Update or remove its alerts, or dismiss this if they still stand.";
  }
  if (entry.suggestedLevel === null) {
    return entry.levelAtTrigger === null ? null : `Level ${entry.levelAtTrigger} still stands.`;
  }
  return `Suggest moving ${entry.levelAtTrigger} to ${entry.suggestedLevel}.`;
}

export interface StoryLine {
  at: string;
  text: string;
  /** A purchase, sale or stop sale (`holdingLines`), which the page sets apart. Absent on every other beat. */
  trade?: true;
}

export interface TickerStory {
  symbol: string;
  held: boolean;
  /** Chronological beats: triggers and the re-levels between them. */
  lines: StoryLine[];
  /** One-sentence summary of the whole thread. */
  summary: string;
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
}

/**
 * The position's beats for one symbol. Lots bought or removed together (an
 * import, a whole position removed) are one beat. Worded from whether the
 * position was empty before or after. A buy states no size or price. A sale
 * does (the user's call, 2026-10-07: sales are kept for analysis and for the
 * story): shares, price, and the result against what those shares cost. That
 * is safe only because stories travel in the vault and nowhere else in the
 * clear (siteDocument empties them). A removal is called a sale only when a
 * sale was recorded (Sale, since 2026-10-07); before that, and for a removal
 * that named no price, nothing says whether it was one.
 */
/** Whether any lot of the symbol was held at `at`, from the events up to and including it. */
function heldAt(symbol: string, at: string, events: HoldingEvent[]): boolean {
  const lots = new Set<string>();
  for (const e of events) {
    if (e.at > at) break;
    if (e.symbol.toUpperCase() !== symbol.toUpperCase()) continue;
    if (e.type === "lot.add") lots.add(e.lotId);
    else if (!e.partial) lots.delete(e.lotId);
  }
  return lots.size > 0;
}

/**
 * "12 shares at 46.34, up 14.0% on what they cost". Two sales recorded at the
 * same instant are one beat, told at their average price.
 */
function saleText(sales: SaleSummary[]): string {
  const count = sales.reduce((sum, s) => sum + s.count, 0);
  const proceeds = sales.reduce((sum, s) => sum + s.count * s.price, 0);
  const cost = sales.reduce((sum, s) => sum + s.cost, 0);
  const shares = `${Math.round(count * 1e6) / 1e6} share${count === 1 ? "" : "s"}`;
  const price = (proceeds / count).toFixed(2);
  if (cost <= 0) return `${shares} at ${price}`;
  const pct = ((proceeds - cost) / cost) * 100;
  const result = Math.abs(pct) < 0.05 ? "even with what they cost" : `${pct > 0 ? "up" : "down"} ${Math.abs(pct).toFixed(1)}% on what they cost`;
  return `${shares} at ${price}, ${result}`;
}

/**
 * What a stop sale adds, for judging whether stops sit too tight: where the
 * stop was against what the shares cost, and how far the fill landed from it.
 * "The stop was 7.80, 1.4% over cost; it filled 0.1% under it." Empty unless
 * every sale in the beat was a stop with a recorded price, and they agree.
 */
function stopText(sales: SaleSummary[]): string {
  const stops = new Set(sales.map((s) => s.stop?.price ?? null));
  const [stop] = [...stops];
  if (stops.size !== 1 || stop === null || stop === undefined || !(stop > 0)) return "";
  const count = sales.reduce((sum, s) => sum + s.count, 0);
  const costPerShare = sales.reduce((sum, s) => sum + s.cost, 0) / count;
  const price = sales.reduce((sum, s) => sum + s.count * s.price, 0) / count;
  const vsCost = costPerShare > 0 ? ((stop - costPerShare) / costPerShare) * 100 : null;
  const where =
    vsCost === null ? "" : Math.abs(vsCost) < 0.05 ? ", at cost" : `, ${Math.abs(vsCost).toFixed(1)}% ${vsCost > 0 ? "over" : "under"} cost`;
  const slip = ((price - stop) / stop) * 100;
  const fill = Math.abs(slip) < 0.05 ? "it filled at the stop" : `it filled ${Math.abs(slip).toFixed(1)}% ${slip > 0 ? "over" : "under"} it`;
  return ` The stop was ${stop.toFixed(2)}${where}; ${fill}`;
}

/** "5 shares at 100.00", at the average price when several lots are bought at once. */
function buyText(buys: BuySummary[]): string {
  const count = buys.reduce((sum, b) => sum + b.count, 0);
  const cost = buys.reduce((sum, b) => sum + b.count * b.price, 0);
  return `${Math.round(count * 1e6) / 1e6} share${count === 1 ? "" : "s"} at ${(cost / count).toFixed(2)}`;
}

function holdingLines(symbol: string, events: HoldingEvent[]): StoryLine[] {
  const own = events.filter((e) => e.symbol.toUpperCase() === symbol.toUpperCase());
  const lots = new Set<string>();
  let everHeld = false;
  const lines: StoryLine[] = [];
  for (let i = 0; i < own.length; ) {
    const { type, at } = own[i];
    const wasEmpty = lots.size === 0;
    const sales = new Map<string, SaleSummary>();
    const buys: BuySummary[] = [];
    let beat = 0;
    for (; i < own.length && own[i].type === type && own[i].at === at; i++) {
      const sale = own[i].sale;
      if (sale !== undefined) sales.set(sale.id, sale);
      beat++;
      const buy = own[i].buy;
      if (buy !== undefined) buys.push(buy);
      if (type === "lot.add") lots.add(own[i].lotId);
      else if (!own[i].partial) lots.delete(own[i].lotId);
    }
    // Said only when every lot in the beat knows its size; a removed lot keeps none.
    const buyDetail = type === "lot.add" && buys.length === beat ? `: ${buyText(buys)}` : "";
    const sold = [...sales.values()];
    // A beat is told as a stop's only when every sale in it was one.
    const byStop = sold.length > 0 && sold.every((s) => s.stop !== undefined);
    const seller = byStop ? "a stop sold" : "you sold";
    const stopLine = byStop ? stopText(sold) : "";
    const stopDetail = stopLine === "" ? "" : `.${stopLine}`;
    const text =
      type === "lot.add"
        ? wasEmpty
          ? `you bought ${symbol}${everHeld ? " again" : ""}${buyDetail}`
          : `you added to your ${symbol} position${buyDetail}`
        : lots.size === 0
          ? sales.size > 0
            ? `${seller} your ${symbol} position: ${saleText(sold)}${stopDetail}`
            : `you closed your ${symbol} position`
          : sales.size > 0
            ? `${seller} part of your ${symbol} position: ${saleText(sold)}${stopDetail}`
            : `you trimmed your ${symbol} position`;
    everHeld = true;
    lines.push({ at, text: `${shortDate(at)}: ${text}.`, trade: true });
  }
  return lines;
}

/**
 * What a closed entry's story says was done, keyed so one change that closed
 * several entries is told once. Null when there is nothing to tell:
 *
 * - **Buying and selling** close entries too, but `holdingLines` tells those
 *   from the lots themselves, dated at the purchase, so a line here would
 *   tell the same buy twice.
 * - **Entries closed before `closedBy` existed** (2026-10-05) say only the
 *   level move an edit or an apply recorded, as they always did.
 */
function closingChange(entry: RevisitEntry): { key: string; text: string } | null {
  const by = entry.closedBy;
  if (by === undefined) {
    const from = entry.appliedFrom;
    const to = entry.appliedTo;
    return from == null || to == null ? null : { key: `${entry.alertId}|${entry.resolvedAt}|${from}|${to}`, text: levelMoveText(from, to) };
  }
  const key = `${by.change}|${entry.resolvedAt}|${by.alertId ?? ""}`;
  const condition = by.condition === undefined ? "" : ` "${by.condition}"`;
  switch (by.change) {
    case "alert.edit":
    case "revisit.apply":
      return { key, text: by.moved ? levelMoveText(by.moved.from, by.moved.to) : `changed an alert to${condition}` };
    case "alert.follow":
      return { key, text: by.moved ? `the level followed price from ${by.moved.from} to ${by.moved.to}` : `the level followed price` };
    case "alert.add":
      return { key, text: `added an alert,${condition}` };
    case "alert.remove":
      return { key, text: `removed the alert${condition}` };
    case "lot.edit":
      return { key, text: `edited a ${entry.symbol} lot` };
    case "stop.add":
      return { key, text: `set a ${entry.symbol} stop` };
    case "stop.edit":
      return { key, text: `changed your ${entry.symbol} stop` };
    case "stop.remove":
      return { key, text: `removed your ${entry.symbol} stop` };
    case "lot.add":
    case "lot.remove":
    case "position.remove":
      return null;
  }
}

const levelMoveText = (from: number, to: number): string => `${to > from ? "raised" : "lowered"} the level ${from} to ${to}`;

/**
 * Threads one ticker's entries into a story. The interesting shape this
 * exposes is the chase: fired, re-levelled higher, fired again. That pattern
 * is invisible in a flat list of triggers but is the whole reason the revisit
 * queue exists.
 *
 * Legacy follow-up entries (`followUpOf`) are skipped: their crossing is
 * already told as part of the fire they follow.
 *
 * Buys and removals from `ctx.holdingEvents` are woven in by time, so a buy
 * the day after a fire, or a sale after a reversal, reads next to it.
 */
export function tickerStory(symbol: string, entriesInput: RevisitEntry[], ctx: NarrativeContext): TickerStory {
  const entries = entriesInput
    .filter((e) => e.followUpOf === undefined)
    .sort((a, b) => a.triggeredAt.localeCompare(b.triggeredAt));
  const held = ctx.heldSymbols.has(symbol.toUpperCase());
  const lines: StoryLine[] = [];

  // Open on when this name entered the picture, so the thread reads as a
  // history rather than starting mid-stream at the first trigger.
  const origin = entries.find((e) => e.watchingSince !== null);
  if (origin?.watchingSince != null && origin.watchingSince < entries[0].triggeredAt) {
    lines.push({
      at: origin.watchingSince,
      text: `${shortDate(origin.watchingSince)}: you started watching ${symbol}${
        origin.watchingSinceApprox ? " (or earlier)" : ""
      }.`,
    });
  }

  // One change closes every open entry for its symbol (closeRevisitsForSymbol),
  // so several entries carry the same closure. It happened once; say it once.
  const changesTold = new Set<string>();
  for (const entry of entries) {
    // With the history known, "Holding X" means held when it fired, not now:
    // a story that says you bought on Sep 3 can't call an Aug 20 fire a holding.
    const headlineCtx =
      ctx.holdingEvents === undefined
        ? ctx
        : { heldSymbols: heldAt(symbol, entry.triggeredAt, ctx.holdingEvents) ? new Set([symbol.toUpperCase()]) : new Set<string>() };
    lines.push({ at: entry.triggeredAt, text: `${shortDate(entry.triggeredAt)}: ${triggerHeadline(entry, headlineCtx)}.` });
    if (entry.status === "applied") {
      const change = closingChange(entry);
      if (change === null || changesTold.has(change.key)) continue;
      changesTold.add(change.key);
      const at = entry.resolvedAt ?? entry.triggeredAt;
      lines.push({ at, text: `${shortDate(at)}: you ${change.text}.` });
    } else if (entry.status === "dismissed" && entry.supersededBy === undefined) {
      lines.push({
        at: entry.resolvedAt ?? entry.triggeredAt,
        text: `${shortDate(entry.resolvedAt ?? entry.triggeredAt)}: you left the level where it was.`,
      });
    }
  }

  lines.push(...holdingLines(symbol, ctx.holdingEvents ?? []));
  // Stable, so beats at the same instant keep the order they were told in.
  lines.sort((a, b) => a.at.localeCompare(b.at));

  const triggers = entries.length;
  // Moves, not closed entries: one edit closes several, and a lot or stop
  // change closes them with no move at all.
  const applied = new Set(
    entries
      .filter((e) => e.status === "applied" && e.appliedFrom != null && e.appliedTo != null)
      .map((e) => `${e.alertId}|${e.resolvedAt}|${e.appliedFrom}|${e.appliedTo}`)
  ).size;
  const open = entries.filter((e) => e.status === "open").length;
  const reversed = entries.filter((e) => reversalOf(e) !== null).length;
  const first = entries[0];
  const last = entries[entries.length - 1];

  let summary: string;
  if (triggers === 0) {
    summary = `${symbol}: nothing on record.`;
  } else if (triggers === 1) {
    summary = `${symbol} fired once, ${shortDate(first.triggeredAt)}${reversed > 0 ? ", then reversed" : ""}${
      open > 0 ? ", still waiting on you" : ""
    }.`;
  } else {
    const climbed =
      first.levelAtTrigger !== null && last.levelAtTrigger !== null && last.levelAtTrigger > first.levelAtTrigger;
    const fired = `${symbol} has fired ${triggers} times since ${shortDate(first.triggeredAt)}`;
    const chase = climbed
      ? `, walking its level from ${first.levelAtTrigger} up to ${last.levelAtTrigger}`
      : applied > 0
        ? `, re-levelled ${applied} time${applied === 1 ? "" : "s"}`
        : "";
    const reversals = reversed > 0 ? `, ${reversed} of them reversed` : "";
    summary = `${fired}${chase}${reversals}${open > 0 ? `, with ${open} still open` : ""}.`;
  }

  return { symbol, held, lines, summary };
}

/**
 * The stories worth telling: held positions first, then the most recently
 * active. It sorted by length until 2026-10-07, which under a cap of five kept
 * the same five long histories on top no matter what happened elsewhere.
 */
const lastAt = (story: TickerStory): string => story.lines.reduce((latest, l) => (l.at > latest ? l.at : latest), "");

export function buildStories(
  entries: RevisitEntry[],
  ctx: NarrativeContext,
  opts: { limit?: number; minTriggers?: number } = {}
): TickerStory[] {
  const minTriggers = opts.minTriggers ?? 2;
  // A single fire is a thread once you have bought or sold around it.
  const traded = new Set((ctx.holdingEvents ?? []).map((e) => e.symbol.toUpperCase()));
  const bySymbol = new Map<string, RevisitEntry[]>();
  for (const e of entries) {
    // A legacy follow-up is part of another fire, not a trigger of its own.
    if (e.followUpOf !== undefined) {
      continue;
    }
    bySymbol.set(e.symbol, [...(bySymbol.get(e.symbol) ?? []), e]);
  }

  const stories: TickerStory[] = [];
  for (const [symbol, symbolEntries] of bySymbol) {
    if (symbolEntries.length < minTriggers && !traded.has(symbol.toUpperCase())) {
      continue;
    }
    stories.push(tickerStory(symbol, symbolEntries, ctx));
  }

  stories.sort((a, b) => {
    // Positions first, then whatever happened most recently.
    if (a.held !== b.held) {
      return a.held ? -1 : 1;
    }
    return lastAt(b).localeCompare(lastAt(a)) || a.symbol.localeCompare(b.symbol);
  });
  return opts.limit ? stories.slice(0, opts.limit) : stories;
}

export type { Session };

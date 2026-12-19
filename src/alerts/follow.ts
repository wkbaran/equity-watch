/**
 * Levels that follow price on their own (the user's ask, 2026-12-18). An
 * unheld static alert whose price has gone `followAtr` ATRs the wrong way is
 * moved to the level a drift would propose (proposeLevel.ts), and the move is
 * logged (autoLog.ts) for the Log view.
 *
 * It sits past the drift threshold on purpose: from `driftAtr` to `followAtr`
 * a drift row proposes the level and waits for a decision; past `followAtr`
 * the case is clear enough to make the move and say so. Both come from the
 * same 144 hand re-levels: the old level sat a median 3.95 ATRs from price.
 *
 * Things that look simplifiable and aren't:
 * - **Held symbols never move.** Their level comes from the purchase
 *   (holdings cover), and the user doesn't reset those after a drop.
 * - **Only towards price.** A level is never moved further away, and never
 *   across price: the proposal sits on the alert's side by construction.
 * - **It never cancels another alert.** The page's edit would displace a
 *   farther rival on the same side; an unasked move must not take anything
 *   away, so a rival makes it skip, and the drift row stays for a person.
 * - **Re-seeded like any moved level**: side, crossing baseline and the
 *   minute-bar watermark, so the move neither fires the alert nor replays
 *   bars from before it against the new level. A waiting price event goes.
 * - **It closes only the alert's own drift rows**, as applied with the move.
 *   Automatic paths don't count as acting on the symbol (CLAUDE.md), so its
 *   fires stay in the queue.
 */

import { describeAlertCondition } from "./describe.js";
import { newAutoChange, type AutoChange } from "./autoLog.js";
import type { Alert, CrossDirection, StaticAlert } from "./models.js";
import { proposeLevel } from "./proposeLevel.js";
import { lastActivity, type QueueSettings } from "./queueRules.js";
import type { RevisitEntry } from "./revisit.js";
import { round } from "../round.js";

export interface FollowResult {
  changes: AutoChange[];
  /** Stored drift entries it closed, in place. */
  closed: RevisitEntry[];
  /** One terminal line per move or skip. */
  lines: string[];
}

export function followLevels(
  alerts: Alert[],
  entries: RevisitEntry[],
  prices: Map<string, number>,
  atrs: Map<string, number>,
  held: Set<string>,
  ignored: Set<string>,
  now: Date,
  settings: QueueSettings
): FollowResult {
  const result: FollowResult = { changes: [], closed: [], lines: [] };
  if (settings.followAtr === null) return result;
  const nowIso = now.toISOString();
  for (const alert of alerts) {
    if (alert.status !== "live" || alert.kind !== "static" || alert.direction === "either") continue;
    const symbol = alert.symbol.toUpperCase();
    if (held.has(symbol) || ignored.has(symbol)) continue;
    const price = prices.get(alert.symbol);
    const atr = atrs.get(alert.symbol);
    if (price === undefined || atr === undefined || !(atr > 0)) continue;
    const dir: CrossDirection = alert.direction;
    const gap = (dir === "up" ? alert.level - price : price - alert.level) / atr;
    if (gap < settings.followAtr) continue;
    if (now.getTime() - new Date(lastActivity(alert, entries)).getTime() < settings.driftDays * 86_400_000) continue;
    const proposed = proposeLevel(price, atr, dir, settings.proposeAtr);
    if (proposed === null || (dir === "up" ? proposed.level >= alert.level : proposed.level <= alert.level)) continue;

    const side = proposed.level < price ? "below" : "above";
    const rival = alerts.find(
      (a) => (a.kind === "static" || a.kind === "trailing") && a.id !== alert.id && a.status === "live" && a.symbol === alert.symbol && a.side === side
    );
    if (rival !== undefined) {
      result.lines.push(`  ${alert.symbol}: level ${alert.level} not followed to ${proposed.level}; alert ${rival.id} already watches that side.`);
      continue;
    }

    const from = alert.level;
    move(alert, proposed.level, price, nowIso);
    const condition = describeAlertCondition(alert);
    for (const e of entries) {
      if (e.alertId !== alert.id || e.reason !== "drift" || e.status !== "open") continue;
      e.status = "applied";
      e.resolvedAt = nowIso;
      e.appliedFrom = from;
      e.appliedTo = alert.level;
      e.closedBy = { change: "alert.follow", alertId: alert.id, condition, moved: { from, to: alert.level } };
      result.closed.push(e);
    }
    const way = dir === "up" ? "down" : "up";
    const text =
      `Followed price ${way}: ${from} → ${alert.level}. Price ${price} was ${round(gap, 1)} ATRs ` +
      `${dir === "up" ? "under" : "over"} the level (ATR ${round(atr, 2)}); ${proposed.basis}.`;
    result.changes.push(newAutoChange({ kind: "follow", symbol: alert.symbol, alertId: alert.id, from, to: alert.level, text }, now));
    result.lines.push(`  ${alert.symbol}: ${text}`);
  }
  return result;
}

/** Sets the level and re-seeds against `price`, as `editAlert` does for a moved level. */
function move(alert: StaticAlert, level: number, price: number, nowIso: string): void {
  alert.level = level;
  alert.side = level < price ? "below" : "above";
  alert.lastKnownSide = price > level ? "above" : "below";
  alert.lastEvaluatedAt = nowIso;
  alert.mutedUntil = null;
  delete alert.primed;
}

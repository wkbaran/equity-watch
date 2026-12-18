/**
 * ATR(14) on each fire, as of the close before the fire's trading day: what a
 * stop placed at that moment would have been set from. The page shows a
 * STOP_ATR_MULTIPLE stop under the trigger price beside it, so a fire reads
 * as "a buy here would have stopped at ...".
 *
 * Recorded on the entry rather than computed at build time, because it needs
 * daily bars (one request per symbol and day) and the dashboard build is
 * meant to spend no market data on a quiet run. A fire's ATR never changes
 * once its day has closed, so it is looked up once.
 */

import { marketDate } from "../marketHours.js";
import { isFire } from "./queueRules.js";
import type { RevisitEntry } from "./revisit.js";

/** Lookups per run, newest fires first, so a backlog drains over a few checks without eating the rate limit. */
export const FIRE_ATR_LOOKUPS_PER_RUN = 30;

/**
 * Sets `atr` on fires that have none, in place, newest first. `atrBefore`
 * returns ATR(14) from the daily bars before `date`, null when there is too
 * little history (recorded, so it isn't asked again), or undefined when it
 * couldn't find out (no login, a failed fetch), which leaves the entry for a
 * later run. Entries on the same symbol and trading day share one lookup.
 * Returns the entries it set.
 */
export async function fillFireAtrs(
  entries: RevisitEntry[],
  atrBefore: (symbol: string, date: string) => Promise<number | null | undefined>,
  maxLookups = FIRE_ATR_LOOKUPS_PER_RUN
): Promise<RevisitEntry[]> {
  const wanting = entries
    .filter((e) => isFire(e) && e.followUpOf === undefined && e.atr === undefined)
    .sort((a, b) => b.triggeredAt.localeCompare(a.triggeredAt));
  const looked = new Map<string, number | null | undefined>();
  const filled: RevisitEntry[] = [];
  for (const e of wanting) {
    const date = marketDate(new Date(e.triggeredAt));
    const key = `${e.symbol}|${date}`;
    if (!looked.has(key)) {
      if (looked.size >= maxLookups) continue;
      looked.set(key, await atrBefore(e.symbol, date));
    }
    const atr = looked.get(key);
    if (atr === undefined) continue;
    e.atr = atr;
    filled.push(e);
  }
  return filled;
}

/**
 * ATR(14) for every symbol with a live alert, kept in one small file so the
 * Alerts page and the queue rules can measure a gap in ATRs rather than in
 * percent. Ten percent is a couple of ordinary days for a $1 ticker and weeks
 * of travel for a $300 stock; a gap in ATRs reads the same for both.
 *
 * ATR only changes at the close, so each symbol is looked up once per trading
 * date, from the completed daily bars before it. `alert check` refreshes a few
 * dozen symbols a run (stalest first), so a book of 700 is current within the
 * first couple of hours of pre-market without bursting the 120-a-minute limit,
 * and every later run of the day costs nothing. `dashboard` only reads the file.
 *
 * A stale value is still used, up to `MAX_ATR_AGE_DAYS`: ATR moves slowly, and
 * yesterday's is far better than none while the refresh catches up.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../beta.js";

export const ALERT_ATR_FILE = join(".cache", "atr.json");

/** Symbols looked up per run. A run spends at most this many daily-bar requests here. */
export const ATR_REFRESHES_PER_RUN = 60;

/** Calendar days a stored ATR stays usable while the refresh hasn't reached it. */
export const MAX_ATR_AGE_DAYS = 10;

export interface SymbolAtr {
  /** The trading date it was looked up for: ATR over the completed bars before it. */
  asOf: string;
  /** ATR(14) in dollars. Null when there was too little history. */
  atr: number | null;
}

export type AtrStore = Record<string, SymbolAtr>;

export function loadAtrStore(file: string = ALERT_ATR_FILE): AtrStore {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as AtrStore;
  } catch {
    // A cache, not state: a damaged file is rebuilt by the next refreshes.
    return {};
  }
}

export function saveAtrStore(store: AtrStore, file: string = ALERT_ATR_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
}

function daysBetweenDates(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
}

/** Usable ATRs on `today`: symbol to dollars, skipping nulls and values older than `maxAgeDays`. */
export function currentAtrs(store: AtrStore, today: string, maxAgeDays = MAX_ATR_AGE_DAYS): Map<string, number> {
  const out = new Map<string, number>();
  for (const [symbol, rec] of Object.entries(store)) {
    if (rec.atr === null || rec.atr <= 0) continue;
    if (daysBetweenDates(rec.asOf, today) > maxAgeDays) continue;
    out.set(symbol, rec.atr);
  }
  return out;
}

/**
 * Looks up the symbols whose ATR isn't for `today`, in place, never-seen first
 * and then stalest. `lookup` returns the ATR, null for too little history
 * (recorded, so it waits for tomorrow), or undefined when it couldn't find out
 * (a failed fetch), which leaves the symbol for a later run. Returns the
 * symbols it set. Symbols no longer asked for are dropped, so the file follows
 * the alert book.
 */
export async function refreshAtrs(
  store: AtrStore,
  symbols: Iterable<string>,
  today: string,
  lookup: (symbol: string) => Promise<number | null | undefined>,
  maxLookups = ATR_REFRESHES_PER_RUN
): Promise<string[]> {
  const wanted = new Set(symbols);
  for (const symbol of Object.keys(store)) {
    if (!wanted.has(symbol)) delete store[symbol];
  }
  const due = [...wanted]
    .filter((s) => store[s]?.asOf !== today)
    .sort((a, b) => (store[a]?.asOf ?? "").localeCompare(store[b]?.asOf ?? "") || a.localeCompare(b));
  const set: string[] = [];
  for (const symbol of due.slice(0, maxLookups)) {
    const atr = await lookup(symbol);
    if (atr === undefined) continue;
    store[symbol] = { asOf: today, atr };
    set.push(symbol);
  }
  return set;
}

/** Signed distance of `price` from `reference` in ATRs; positive above. Null when either is missing. */
export function gapInAtrs(price: number | null, reference: number | null, atr: number | undefined | null): number | null {
  if (price === null || reference === null || atr === undefined || atr === null || atr <= 0) return null;
  return (price - reference) / atr;
}

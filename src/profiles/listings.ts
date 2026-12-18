/**
 * Each symbol's current primary listing, as Schwab's quotes report it.
 *
 * The FMP profile cache never expires, so a symbol that changes exchange keeps
 * its old one there for ever: on 2026-12-18 GM, HLT and LUMN (all moved from
 * NYSE to Nasdaq) opened charts under `NYSE:`, which TradingView can't find.
 * Every Schwab quote already carries the listing at no extra request, so the
 * commands that fetch quotes record it here and chart links prefer it.
 *
 * Kept in the profile cache directory as `_listings.json`; the leading
 * underscore keeps `listCachedProfiles` from reading it as a profile.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../beta.js";
import { errorText } from "../errorText.js";
import type { CompanyProfile } from "../providers/fmp.js";
import type { Quote } from "../providers/schwab.js";
import { exchangesFromProfiles, mapExchange } from "../tradingview.js";

const LISTINGS_FILE = "_listings.json";

export function loadListings(cacheDir: string): Record<string, string> {
  const file = join(cacheDir, LISTINGS_FILE);
  if (!existsSync(file)) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as Record<string, string>;
  } catch {
    // A damaged file costs only chart prefixes, which the profiles still supply.
    return {};
  }
}

/**
 * Merge the listings these quotes carry. Writes only when one changed, so a
 * quiet run doesn't rewrite the file. Never throws: a chart prefix is not worth
 * failing a check over.
 */
export function recordListings(cacheDir: string, quotes: ReadonlyMap<string, Quote>): void {
  try {
    const listings = loadListings(cacheDir);
    let changed = false;
    for (const [symbol, quote] of quotes) {
      if (quote.listing && listings[symbol] !== quote.listing) {
        listings[symbol] = quote.listing;
        changed = true;
      }
    }
    if (changed) {
      mkdirSync(cacheDir, { recursive: true });
      const sorted = Object.fromEntries(Object.entries(listings).sort(([a], [b]) => a.localeCompare(b)));
      writeFileAtomic(join(cacheDir, LISTINGS_FILE), `${JSON.stringify(sorted, null, 2)}\n`);
    }
  } catch (err) {
    console.error(`  ! could not record listings (${errorText(err)})`);
  }
}

/**
 * Symbol to exchange for chart links: Schwab's listing where TradingView has a
 * prefix for it, else the FMP profile's. A listing with no prefix (the Texas
 * Stock Exchange, a dual listing) leaves FMP's answer standing.
 */
export function knownExchanges(cacheDir: string, profiles: CompanyProfile[]): Map<string, string> {
  const exchanges = exchangesFromProfiles(profiles);
  for (const [symbol, listing] of Object.entries(loadListings(cacheDir))) {
    if (mapExchange(listing) !== null) {
      exchanges.set(symbol, listing);
    }
  }
  return exchanges;
}

import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { knownExchanges, loadListings, recordListings } from "../src/profiles/listings.js";
import { listCachedProfiles, saveCachedProfile } from "../src/profiles/store.js";
import type { Quote } from "../src/providers/schwab.js";

const quote = (listing?: string): Quote => ({ lastPrice: 1, totalVolume: 0, ...(listing ? { listing } : {}) });
const profile = (symbol: string, exchange: string | null) => ({ symbol, companyName: null, sector: null, industry: null, description: null, exchange });

describe("listings", () => {
  it("lets Schwab's current listing override a stale FMP exchange", () => {
    const dir = mkdtempSync(join(tmpdir(), "listings-"));
    saveCachedProfile(dir, profile("LUMN", "NYSE"));
    saveCachedProfile(dir, profile("PPL", "NYSE"));
    recordListings(dir, new Map([["LUMN", quote("Nasdaq")]]));
    const exchanges = knownExchanges(dir, listCachedProfiles(dir));
    expect(exchanges.get("LUMN")).toBe("Nasdaq");
    expect(exchanges.get("PPL")).toBe("NYSE");
  });

  it("is not read as a profile", () => {
    const dir = mkdtempSync(join(tmpdir(), "listings-"));
    recordListings(dir, new Map([["ABNB", quote("Nasdaq")]]));
    expect(listCachedProfiles(dir)).toEqual([]);
    expect(knownExchanges(dir, []).get("ABNB")).toBe("Nasdaq");
  });

  it("keeps FMP's answer where TradingView has no prefix for the listing", () => {
    const dir = mkdtempSync(join(tmpdir(), "listings-"));
    recordListings(dir, new Map([["XYZ", quote("Texas Stock Exchange")]]));
    expect(knownExchanges(dir, [profile("XYZ", "NYSE")]).get("XYZ")).toBe("NYSE");
  });

  it("rewrites the file only when a listing changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "listings-"));
    recordListings(dir, new Map([["GM", quote("Nasdaq")], ["ADC", quote()]]));
    const file = join(dir, "_listings.json");
    const before = statSync(file).mtimeMs;
    const text = readFileSync(file, "utf-8");
    recordListings(dir, new Map([["GM", quote("Nasdaq")]]));
    expect(statSync(file).mtimeMs).toBe(before);
    expect(readFileSync(file, "utf-8")).toBe(text);
    expect(loadListings(dir)).toEqual({ GM: "Nasdaq" });
  });
});

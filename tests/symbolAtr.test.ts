import { describe, expect, it } from "vitest";
import { currentAtrs, gapInAtrs, refreshAtrs, type AtrStore } from "../src/alerts/symbolAtr.js";
import { buildAlertRows } from "../src/web/alertsPage.js";
import type { StaticAlert } from "../src/alerts/models.js";

function staticAlert(overrides: Partial<StaticAlert> = {}): StaticAlert {
  return {
    id: "a1",
    symbol: "AAPL",
    status: "live",
    createdAt: "2026-09-01T00:00:00.000Z",
    livePriceAtCreation: 100,
    triggerCount: 0,
    lastTriggeredAt: null,
    lastTriggerPrice: null,
    mutedUntil: null,
    watchingSince: "2026-01-01T00:00:00.000Z",
    watchingSinceApprox: false,
    priceAtWatchStart: null,
    triggerSnapshot: null,
    kind: "static",
    side: "above",
    direction: "up",
    level: 110,
    lastKnownSide: "below",
    ...overrides,
  };
}

describe("refreshAtrs", () => {
  it("looks up never-seen symbols first, then the stalest, up to the cap", async () => {
    const store: AtrStore = { OLD: { asOf: "2026-12-10", atr: 1 }, NEWER: { asOf: "2026-12-15", atr: 2 }, TODAY: { asOf: "2026-12-18", atr: 3 } };
    const asked: string[] = [];
    const set = await refreshAtrs(store, ["TODAY", "NEWER", "OLD", "FRESH"], "2026-12-18", async (s) => (asked.push(s), 9), 2);
    expect(asked).toEqual(["FRESH", "OLD"]);
    expect(set).toEqual(["FRESH", "OLD"]);
    expect(store.NEWER.asOf).toBe("2026-12-15");
    expect(store.OLD).toEqual({ asOf: "2026-12-18", atr: 9 });
  });

  it("records too little history as null, leaves a failure for later, and drops symbols no longer asked for", async () => {
    const store: AtrStore = { GONE: { asOf: "2026-12-17", atr: 1 } };
    await refreshAtrs(store, ["THIN", "FAIL"], "2026-12-18", async (s) => (s === "THIN" ? null : undefined));
    expect(store).toEqual({ THIN: { asOf: "2026-12-18", atr: null } });
  });
});

describe("currentAtrs", () => {
  it("keeps a stale value for a while, but not nulls or very old ones", () => {
    const store: AtrStore = {
      A: { asOf: "2026-12-17", atr: 1.5 },
      B: { asOf: "2026-12-01", atr: 2 },
      C: { asOf: "2026-12-18", atr: null },
    };
    expect([...currentAtrs(store, "2026-12-18")]).toEqual([["A", 1.5]]);
  });
});

describe("gapInAtrs", () => {
  it("reads the same percent very differently for a $1 and a $300 stock", () => {
    // Both 10% under their level.
    expect(gapInAtrs(0.9, 1, 0.08)).toBeCloseTo(-1.25);
    expect(gapInAtrs(270, 300, 6)).toBeCloseTo(-5);
    expect(gapInAtrs(null, 300, 6)).toBeNull();
    expect(gapInAtrs(270, 300, undefined)).toBeNull();
  });
});

describe("alert rows", () => {
  it("carry the ATR and the gap in ATRs, rounded, null without an ATR", () => {
    const quotes = new Map([["ZZZ", { symbol: "ZZZ", lastPrice: 90 }]]) as never;
    const [row] = buildAlertRows([staticAlert({ symbol: "ZZZ", level: 100 })], quotes, new Set(), new Map(), new Set(), new Map([["ZZZ", 3]]));
    expect(row).toMatchObject({ atr: 3, vsLevelAtr: -3.3 });
    expect(buildAlertRows([staticAlert({ symbol: "ZZZ", level: 100 })], quotes, new Set())[0]).toMatchObject({ atr: null, vsLevelAtr: null });
  });
});

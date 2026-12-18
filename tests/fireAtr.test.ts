import { describe, expect, it } from "vitest";
import { fillFireAtrs } from "../src/alerts/fireAtr.js";
import type { RevisitEntry } from "../src/alerts/revisit.js";

function entry(id: string, triggeredAt: string, overrides: Partial<RevisitEntry> = {}): RevisitEntry {
  return {
    id,
    alertId: `a-${id}`,
    symbol: "ABC",
    kind: "static",
    triggeredAt,
    triggerPrice: 50,
    levelAtTrigger: 49,
    session: "regular",
    watchingSince: null,
    watchingSinceApprox: false,
    priceAtWatchStart: null,
    status: "open",
    appliedFrom: null,
    appliedTo: null,
    suggestedLevel: null,
    suggestedAt: null,
    suggestionBasis: null,
    resolvedAt: null,
    priority: null,
    signals: null,
    ...overrides,
  };
}

describe("fillFireAtrs", () => {
  it("looks each fire up by symbol and its Eastern trading date, once per pair", async () => {
    // 01:30 UTC on the 4th is the evening of the 3rd in New York.
    const a = entry("a", "2026-12-04T01:30:00.000Z", { session: "post" });
    const b = entry("b", "2026-12-03T15:00:00.000Z");
    const asked: string[] = [];
    const filled = await fillFireAtrs([a, b], async (symbol, date) => {
      asked.push(`${symbol} ${date}`);
      return 1.25;
    });
    expect(asked).toEqual(["ABC 2026-12-03"]);
    expect(filled.map((e) => e.id)).toEqual(["a", "b"]);
    expect(a.atr).toBe(1.25);
    expect(b.atr).toBe(1.25);
  });

  it("skips non-fires, legacy follow-ups and fires already looked up, null included", async () => {
    const entries = [
      entry("stopped", "2026-12-03T15:00:00.000Z", { reason: "stopped" }),
      entry("drift", "2026-12-03T15:00:00.000Z", { reason: "drift" }),
      entry("follow", "2026-12-03T15:00:00.000Z", { followUpOf: "x" }),
      entry("known", "2026-12-03T15:00:00.000Z", { atr: 2 }),
      entry("short", "2026-12-03T15:00:00.000Z", { atr: null }),
    ];
    const filled = await fillFireAtrs(entries, async () => 9);
    expect(filled).toEqual([]);
    expect(entries.map((e) => e.atr)).toEqual([undefined, undefined, undefined, 2, null]);
  });

  it("records too little history as null, and leaves a failed lookup for later", async () => {
    const short = entry("short", "2026-12-03T15:00:00.000Z", { symbol: "NEW" });
    const failed = entry("failed", "2026-12-03T15:00:00.000Z", { symbol: "ERR" });
    await fillFireAtrs([short, failed], async (symbol) => (symbol === "NEW" ? null : undefined));
    expect(short.atr).toBeNull();
    expect(failed).not.toHaveProperty("atr");
  });

  it("spends its lookups on the newest fires first", async () => {
    const old = entry("old", "2026-11-02T15:00:00.000Z", { symbol: "OLD" });
    const mid = entry("mid", "2026-11-20T15:00:00.000Z", { symbol: "MID" });
    const fresh = entry("fresh", "2026-12-03T15:00:00.000Z", { symbol: "NEW" });
    const filled = await fillFireAtrs([old, mid, fresh], async () => 1, 2);
    expect(filled.map((e) => e.id)).toEqual(["fresh", "mid"]);
    expect(old).not.toHaveProperty("atr");
  });
});

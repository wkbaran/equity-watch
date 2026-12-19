import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendAutoChanges, loadAutoChanges, newAutoChange, recentAutoChanges } from "../src/alerts/autoLog.js";
import { followLevels } from "../src/alerts/follow.js";
import type { Alert, StaticAlert, TrailingAlert } from "../src/alerts/models.js";
import { applyQueueRules, DEFAULT_QUEUE_SETTINGS } from "../src/alerts/queueRules.js";
import type { RevisitEntry } from "../src/alerts/revisit.js";

const NOW = new Date("2026-10-21T15:00:00.000Z");

function alert(overrides: Partial<StaticAlert> = {}): StaticAlert {
  return {
    id: "a1",
    symbol: "IBM",
    status: "live",
    createdAt: "2026-09-01T14:00:00.000Z",
    livePriceAtCreation: 90,
    triggerCount: 0,
    lastTriggeredAt: null,
    lastTriggerPrice: null,
    mutedUntil: null,
    watchingSince: "2026-09-01T14:00:00.000Z",
    watchingSinceApprox: false,
    priceAtWatchStart: null,
    triggerSnapshot: null,
    kind: "static",
    side: "above",
    direction: "up",
    level: 100,
    lastKnownSide: "below",
    ...overrides,
  };
}

const prices = (p: number) => new Map([["IBM", p]]);
const atrs = (a: number) => new Map([["IBM", a]]);
const run = (alerts: Alert[], price: number, atr: number, opts: { entries?: RevisitEntry[]; held?: string[]; followAtr?: number | null } = {}) =>
  followLevels(alerts, opts.entries ?? [], prices(price), atrs(atr), new Set(opts.held ?? []), new Set(), NOW, {
    ...DEFAULT_QUEUE_SETTINGS,
    ...(opts.followAtr !== undefined ? { followAtr: opts.followAtr } : {}),
  });

describe("followLevels", () => {
  it("moves a level 4 ATRs behind to 1.5 ATR from price, re-seeded, and logs it", () => {
    const a = alert({ primed: { at: "2026-10-01T15:00:00.000Z", price: 100.2, direction: "up" }, mutedUntil: "2026-10-22T00:00:00.000Z" });
    // 100 is 5 ATRs above 90 on an ATR of 2; 90 + 3 = 93, on 50¢ steps.
    const r = run([a], 90, 2);
    expect(a).toMatchObject({ level: 93, side: "above", lastKnownSide: "below", lastEvaluatedAt: NOW.toISOString(), mutedUntil: null });
    expect(a.primed).toBeUndefined();
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({ kind: "follow", symbol: "IBM", alertId: "a1", from: 100, to: 93, at: NOW.toISOString() });
    expect(r.changes[0].text).toBe("Followed price down: 100 → 93. Price 90 was 5 ATRs under the level (ATR 2); 1.5 ATR above price, rounded up to 50¢.");
  });

  it("leaves a gap under 4 ATRs to the drift row", () => {
    const a = alert();
    expect(run([a], 93, 2).changes).toEqual([]);
    expect(a.level).toBe(100);
  });

  it("follows a down alert up, mirrored", () => {
    const a = alert({ direction: "down", side: "below", level: 80, lastKnownSide: "above" });
    run([a], 90, 2);
    expect(a).toMatchObject({ level: 87, side: "below", lastKnownSide: "above" });
  });

  it("never moves a held symbol, an either-way alert, a recent fire, or with following off", () => {
    expect(run([alert()], 80, 2, { held: ["IBM"] }).changes).toEqual([]);
    expect(run([alert({ direction: "either" })], 80, 2).changes).toEqual([]);
    expect(run([alert({ lastTriggeredAt: "2026-10-19T15:00:00.000Z" })], 80, 2).changes).toEqual([]);
    expect(run([alert()], 80, 2, { followAtr: null }).changes).toEqual([]);
  });

  it("never cancels another alert: a rival on the same side makes it skip", () => {
    const rival: TrailingAlert = {
      ...alert({ id: "t1" }),
      kind: "trailing",
      side: "above",
      near: 90,
      trailType: "percent",
      trailValue: 5,
      extremePrice: 90,
      extremeAt: NOW.toISOString(),
    } as TrailingAlert;
    const a = alert();
    const r = run([a, rival], 80, 2);
    expect(a.level).toBe(100);
    expect(rival.status).toBe("live");
    expect(r.lines[0]).toMatch(/alert t1 already watches that side/);
  });

  it("closes the alert's own open drift as applied, and the queue rules raise no new one", () => {
    const entries = applyQueueRules([], [alert()], prices(93), NOW, DEFAULT_QUEUE_SETTINGS, new Set(), { atrs: atrs(2) }).created;
    expect(entries).toHaveLength(1);
    const a = alert();
    const r = run([a], 90, 2, { entries });
    expect(entries[0]).toMatchObject({ status: "applied", appliedFrom: 100, appliedTo: 93, closedBy: { change: "alert.follow", moved: { from: 100, to: 93 } } });
    expect(r.closed).toEqual([entries[0]]);
    expect(applyQueueRules(entries, [a], prices(90), NOW, DEFAULT_QUEUE_SETTINGS, new Set(), { atrs: atrs(2) }).created).toEqual([]);
  });
});

describe("the auto-change log", () => {
  it("appends lines, reads them back, and publishes the last 30 days newest first", () => {
    const file = join(mkdtempSync(join(tmpdir(), "autolog-")), "auto.log.jsonl");
    expect(loadAutoChanges(file)).toEqual([]);
    const old = newAutoChange({ kind: "cover", symbol: "A", alertId: null, from: null, to: 5, text: "old" }, new Date("2026-09-01T15:00:00.000Z"));
    const a = newAutoChange({ kind: "follow", symbol: "B", alertId: "x", from: 10, to: 9, text: "a" }, new Date("2026-10-20T15:00:00.000Z"));
    const b = newAutoChange({ kind: "purchase", symbol: "C", alertId: "y", from: 1, to: 2, text: "b" }, new Date("2026-10-21T14:00:00.000Z"));
    appendAutoChanges([old, a], file);
    appendAutoChanges([b], file);
    expect(loadAutoChanges(file)).toEqual([old, a, b]);
    expect(recentAutoChanges(loadAutoChanges(file), NOW).map((c) => c.text)).toEqual(["b", "a"]);
  });
});

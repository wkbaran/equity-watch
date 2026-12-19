import { describe, expect, it } from "vitest";
import { levelStep, proposeLevel, roundAway } from "../src/alerts/proposeLevel.js";

describe("levelStep", () => {
  it("is the largest dollar fraction no more than a quarter ATR", () => {
    expect(levelStep(0.03)).toBe(0.01);
    expect(levelStep(0.3)).toBe(0.05);
    expect(levelStep(1.1)).toBe(0.25);
    expect(levelStep(2.5)).toBe(0.5);
    expect(levelStep(6)).toBe(1);
    expect(levelStep(12)).toBe(2.5);
    expect(levelStep(25)).toBe(5);
  });
});

describe("roundAway", () => {
  it("rounds up for an up alert and down for a down one, leaving a value already on the step", () => {
    expect(roundAway(3.01, 0.25, "up")).toBe(3.25);
    expect(roundAway(3.25, 0.25, "up")).toBe(3.25);
    expect(roundAway(1.15, 0.05, "up")).toBe(1.15);
    expect(roundAway(3.24, 0.25, "down")).toBe(3);
    expect(roundAway(241.1, 2.5, "up")).toBe(242.5);
  });
});

describe("proposeLevel", () => {
  it("sits 1.5 ATR past price on the alert's side, rounded away from price", () => {
    // 40 + 1.5 x 1.2 = 41.8, on quarters: 42.
    expect(proposeLevel(40, 1.2, "up", 1.5)).toEqual({ level: 42, step: 0.25, basis: "1.5 ATR above price, rounded up to 25¢" });
    // 300 + 1.5 x 11 = 316.5, on $2.50s: 317.5; an ATR of 9 is a $1 step: 314.
    expect(proposeLevel(300, 11, "up", 1.5)?.level).toBe(317.5);
    expect(proposeLevel(300, 9, "up", 1.5)?.level).toBe(314);
    // 20 - 1.5 x 0.8 = 18.8, on dimes, down: 18.8.
    expect(proposeLevel(20, 0.8, "down", 1.5)).toMatchObject({ level: 18.8, basis: "1.5 ATR below price, rounded down to 10¢" });
    expect(proposeLevel(300, 12, "up", 1.5)?.basis).toBe("1.5 ATR above price, rounded up to $2.50");
  });

  it("proposes nothing without an ATR or a price, or below zero", () => {
    expect(proposeLevel(40, null, "up", 1.5)).toBeNull();
    expect(proposeLevel(40, 0, "up", 1.5)).toBeNull();
    expect(proposeLevel(0, 1, "up", 1.5)).toBeNull();
    expect(proposeLevel(1, 2, "down", 1.5)).toBeNull();
  });
});

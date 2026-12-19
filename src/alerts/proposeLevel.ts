/**
 * A new level for an alert that price has left behind: `atrs` ATRs from price
 * on the alert's side, rounded away from price onto a dollar fraction.
 *
 * Both halves come from the user's own re-levels (2026-12-18, 144 levels moved
 * down by hand after a drop). The level they chose sat a median 1.5 ATRs above
 * price, steady from $1 tickers to $100+ stocks and however far the old level
 * had been. Daily-bar structure (earlier highs, clusters of closes) placed it
 * no better than chance, so distance is the rule and structure is not.
 *
 * The rounding is theirs as they described it: levels sit on dollar fractions
 * (1.25, 2.5, 3.25, 5) and round up, away from price. The fraction is the
 * largest step on `LEVEL_STEPS` no more than a quarter of an ATR, so a $3
 * ticker lands on dimes or quarters and a $300 stock on $2.50s or $5s. That
 * step put 72% of the user's levels exactly on it.
 */

import type { CrossDirection } from "./models.js";

/** The dollar fractions a level may sit on. */
export const LEVEL_STEPS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25] as const;

/** A step is at most this fraction of an ATR. */
export const STEP_ATR_FRACTION = 0.25;

/** The largest step no more than a quarter of `atr`; a cent when even that is too coarse. */
export function levelStep(atr: number): number {
  for (let i = LEVEL_STEPS.length - 1; i >= 0; i--) {
    if (LEVEL_STEPS[i] <= STEP_ATR_FRACTION * atr) return LEVEL_STEPS[i];
  }
  return LEVEL_STEPS[0];
}

/**
 * `x` onto a multiple of `step`, up for an `up` alert and down for a `down` one:
 * away from price either way. The epsilon keeps a value already on the step
 * (3.25 / 0.25 = 12.999...) where it is; cents are fixed afterwards so the
 * result prints as the step it is.
 */
export function roundAway(x: number, step: number, dir: CrossDirection): number {
  const n = x / step;
  const k = dir === "up" ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9);
  return Math.round(k * step * 100) / 100;
}

export interface ProposedLevel {
  level: number;
  step: number;
  /** Why this level, in words for the queue row: never the number itself. */
  basis: string;
}

const stepText = (step: number) => (step < 1 ? `${Math.round(step * 100)}¢` : `$${step % 1 === 0 ? step : step.toFixed(2)}`);

/**
 * `atrs` ATRs from `price` on the side the alert waits on (above for `up`),
 * rounded away from price. Null without a usable price or ATR.
 */
export function proposeLevel(price: number, atr: number | null | undefined, dir: CrossDirection, atrs: number): ProposedLevel | null {
  if (!(price > 0) || atr === null || atr === undefined || !(atr > 0)) return null;
  const step = levelStep(atr);
  const raw = dir === "up" ? price + atrs * atr : price - atrs * atr;
  const level = roundAway(raw, step, dir);
  if (!(level > 0)) return null;
  return {
    level,
    step,
    basis: `${atrs} ATR ${dir === "up" ? "above" : "below"} price, rounded ${dir === "up" ? "up" : "down"} to ${stepText(step)}`,
  };
}

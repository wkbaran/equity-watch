/**
 * Every change made to the alert book without someone asking for it at the
 * time: a level that followed price (follow.ts), and the alerts `holdings
 * cover` moves or adds for a purchase or an uncovered position. The page's Log
 * view lists them by day (the user's ask, 2026-12-18), so a level that moved
 * on its own can always be found and judged.
 *
 * Append-only JSON lines in the working directory, beside ops.log.jsonl, and
 * gitignored like it. Each entry's `text` is a template sentence, the same
 * way narrative.ts writes: it is published, so it names a level but never a
 * share count, a basis or a purchase price.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export const AUTO_LOG_FILE = "auto.log.jsonl";

/** Days of the log the site publishes. Older entries stay in the file. */
export const AUTO_LOG_PUBLISH_DAYS = 30;

export type AutoChangeKind = "follow" | "purchase" | "cover";

export interface AutoChange {
  id: string;
  at: string;
  kind: AutoChangeKind;
  symbol: string;
  alertId: string | null;
  /** The level before, null for an alert that was added. */
  from: number | null;
  /** The level after. */
  to: number | null;
  /** One sentence, for the Log view and the terminal. */
  text: string;
}

export function newAutoChange(fields: Omit<AutoChange, "id" | "at">, now: Date = new Date()): AutoChange {
  return { id: randomUUID().slice(0, 8), at: now.toISOString(), ...fields };
}

export function appendAutoChanges(changes: AutoChange[], file: string = AUTO_LOG_FILE): void {
  if (changes.length === 0) return;
  appendFileSync(file, changes.map((c) => JSON.stringify(c)).join("\n") + "\n");
}

export function loadAutoChanges(file: string = AUTO_LOG_FILE): AutoChange[] {
  if (!existsSync(file)) return [];
  const out: AutoChange[] = [];
  for (const line of readFileSync(file, "utf-8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line) as AutoChange);
    } catch {
      // A torn last line from an interrupted write: skip it, keep the rest.
    }
  }
  return out;
}

/** The last `days` days of changes, newest first: what the site publishes. */
export function recentAutoChanges(changes: AutoChange[], now: Date, days: number = AUTO_LOG_PUBLISH_DAYS): AutoChange[] {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  return changes.filter((c) => c.at >= since).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

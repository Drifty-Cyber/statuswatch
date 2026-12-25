import "server-only";
import { createHash } from "node:crypto";

/*
 * Fixed-grid slot arithmetic (ADR 0004): a monitor's slots are jitter + k * interval
 * milliseconds since the Unix epoch. The dispatcher computes the same thing in SQL.
 */

/** The first slot strictly after now: no drift, and missed slots are skipped, not replayed. */
export function nextSlot(intervalSeconds: number, jitterMs: number, now: Date): Date {
  const interval = intervalSeconds * 1000;
  const k = Math.floor((now.getTime() - jitterMs) / interval);
  return new Date((k + 1) * interval + jitterMs);
}

/** Stable per monitor and evenly spread, so monitors do not all fire at second 0. */
export function jitterFor(id: number, intervalSeconds: number): number {
  return parseInt(createHash("sha256").update(`monitor:${id}`).digest("hex").slice(0, 8), 16) % (intervalSeconds * 1000);
}

/**
 * The tick a wake-up belongs to. Claims are made as of this instant, not the instant the function
 * happened to start, so a monitor has exactly one slot between two ticks even though network and
 * cold-start delays vary. Without it, a slot close to the tick would now and then wait a whole extra
 * interval. The allowance covers a database clock slightly ahead of ours.
 */
export function tickTime(now: Date, tickSeconds: number): Date {
  const tick = tickSeconds * 1000;
  return new Date(Math.floor((now.getTime() + Math.min(5000, tick / 2)) / tick) * tick);
}

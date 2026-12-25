# ADR 0004: Slot-based check scheduling with claims, jitter and back-pressure

Status: accepted (M2); the slot arithmetic still applies, the queue and scheduler are superseded by [ADR 0009](0009-nextjs-supabase.md)

## Context

Thousands of monitors each need a check every 30 or 60 seconds. Laravel's scheduler has one-minute resolution. Naive approaches drift (schedule the next check when the last one finished), pile up (dispatch a new check while the last is still waiting on a 30 s timeout) or stampede (every 60 s monitor fires at second 0).

## Decision

- Each monitor stores `next_check_at`. A dispatcher (`monitors:dispatch`, run by the scheduler every minute with an inner loop that ticks every 5 seconds until the minute is over, guarded by `withoutOverlapping` and `onOneServer`) claims due monitors in batches with one `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING ...`, so two dispatchers can never claim the same monitor.
- The claim sets `next_check_at` to the next slot and `claimed_until` to now plus timeout plus grace. A monitor with a live claim is not dispatched again, so a slow target has one check in flight, never a queue of them. The runner clears the claim when it finishes; if the worker dies, the claim expires.
- Slots sit on a fixed grid: `slot = jitter + k * interval` from the Unix epoch. The next slot is the first grid point strictly after now. This never drifts (it does not depend on how long checks took) and skips missed slots instead of bursting catch-up checks after downtime.
- `jitter_offset_ms` is a hash of the monitor id modulo the interval, so monitors spread evenly across the interval and each keeps a stable cadence.
- Back-pressure: if the `checks` queue is longer than `CHECKS_MAX_BACKLOG`, the dispatcher claims nothing that tick and logs a warning. Monitors stay due and are picked up when the queue drains, still on their grid.

## Consequences

- Schedule accuracy is the 5-second tick plus queue wait. Scheduler lag (now minus the slot each monitor was due at) is logged per tick.
- One dispatcher claims; workers scale horizontally.
- The confirmation check (ADR 0006) bypasses the grid: the runner dispatches it immediately.

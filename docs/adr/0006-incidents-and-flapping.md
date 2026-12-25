# ADR 0006: Confirmed incidents and flap suppression

Status: accepted (M3); written for the first, Laravel version, now implemented as described in [ADR 0009](0009-nextjs-supabase.md)

## Context

A single failed request is usually noise: a packet drop, a deploy, a slow GC pause. Alerting on it trains people to ignore alerts. Targets that bounce between up and down produce alert storms.

## Decision

- Each check result updates `consecutive_failures` and `consecutive_successes` on the monitor inside a row lock (`SELECT ... FOR UPDATE`), so a scheduled check and a confirmation cannot race.
- When failures reach `failure_threshold` (default 2) the runner dispatches one immediate confirmation check. Only a failed confirmation flips the monitor to `down` and opens an incident. A passing confirmation resets the failure count.
- Recovery needs `recovery_threshold` (default 2) consecutive successes; it flips the monitor to `up`, resolves the open automatic incident and appends a timeline entry.
- Every up/down transition is written to `state_changes`. A monitor is flapping when it has at least `FLAP_THRESHOLD` (default 4) transitions in a 30-minute window. A flapping monitor gets one "flapping" timeline entry and alert; further open and resolve alerts are suppressed (incidents still open and resolve so the status page stays truthful). The flag clears after a quiet window with no transitions, and the state the monitor settled in is then announced once: a down alert for an incident still open, or a resolved alert for the last one. During maintenance the flag, and so the announcement, waits until the window ends.
- The first result of a new monitor (pending to up or down) is not a state change and does not count towards flapping.
- Checks inside an active maintenance window are recorded but never open incidents or alert. Recovery still works during a window.
- Admins can post updates on any incident and resolve it by hand. Resolving an automatic incident while the target is still down does not reopen it; a new incident opens after the next recovery and confirmed failure.

## Consequences

- Minimum time to alert is roughly threshold times interval plus one confirmation round trip, a deliberate trade for fewer false pages.
- The confirmation check costs one extra request per failure streak, not per failure.

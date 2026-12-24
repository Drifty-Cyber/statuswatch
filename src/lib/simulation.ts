/*
 * The landing page's demo. It follows the same rules as the real result processor
 * (server/monitoring/result-processor.ts) with the default thresholds, on sample data, in the browser only.
 */

export const FAILURE_THRESHOLD = 2;
export const RECOVERY_THRESHOLD = 2;
export const STRIP_LENGTH = 45;

export type Check = { id: number; ok: boolean; confirmation: boolean };
export type Entry = { id: number; minute: number; text: string; tone: "ok" | "fail" | "incident" };
export type Incident = { openedAt: number; resolvedAt: number | null };
type Step = { ok: boolean; confirmation: boolean };

export type Simulation = {
  minute: number;
  status: "up" | "down";
  failures: number;
  successes: number;
  checks: Check[];
  log: Entry[];
  incident: Incident | null;
  /** Checks still to come. Empty means the simulation waits for the visitor. */
  queue: Step[];
  nextId: number;
};

export type SimulationAction = { type: "fail-once" } | { type: "take-down" } | { type: "bring-back" } | { type: "advance" } | { type: "reset" };

const check = (ok: boolean): Step => ({ ok, confirmation: false });

export function initialSimulation(): Simulation {
  const checks = Array.from({ length: STRIP_LENGTH }, (_, id) => ({ id, ok: true, confirmation: false }));
  return {
    minute: 0,
    status: "up",
    failures: 0,
    successes: STRIP_LENGTH,
    checks,
    log: [{ id: STRIP_LENGTH, minute: 0, text: "Checks are passing, one every minute.", tone: "ok" }],
    incident: null,
    queue: [],
    nextId: STRIP_LENGTH + 1,
  };
}

export function simulate(state: Simulation, action: SimulationAction): Simulation {
  if (action.type === "reset") return initialSimulation();
  if (action.type === "advance") return advance(state);
  if (state.queue.length > 0) return state;

  if (action.type === "bring-back") return state.status === "down" ? { ...state, queue: [check(true), check(true)] } : state;
  if (state.status === "down") return state;
  return { ...state, queue: action.type === "fail-once" ? [check(false), check(true)] : [check(false), check(false)] };
}

function advance(state: Simulation): Simulation {
  const [step, ...rest] = state.queue;
  if (!step) return state;

  const next: Simulation = {
    ...state,
    // A confirmation runs at once, in the same minute.
    minute: state.minute + (step.confirmation ? 0 : 1),
    failures: step.ok ? 0 : state.failures + 1,
    successes: step.ok ? state.successes + 1 : 0,
    checks: [...state.checks.slice(1 - STRIP_LENGTH), { id: state.nextId, ...step }],
    log: [...state.log],
    queue: rest,
    nextId: state.nextId + 1,
  };
  const say = (text: string, tone: Entry["tone"]) => next.log.push({ id: next.nextId++, minute: next.minute, text, tone });

  if (step.ok) {
    if (state.status === "down") {
      say(`Check passed (${Math.min(next.successes, RECOVERY_THRESHOLD)} of ${RECOVERY_THRESHOLD}).`, "ok");
      if (next.successes >= RECOVERY_THRESHOLD) {
        next.status = "up";
        if (next.incident) next.incident = { ...next.incident, resolvedAt: next.minute };
        say("Incident resolved. The team gets a second alert.", "incident");
      }
    } else {
      say(state.failures > 0 ? "Check passed. The failure count goes back to zero: no incident, no alert." : "Check passed.", "ok");
    }
  } else if (step.confirmation) {
    say("Confirmation check failed too: unexpected status 503.", "fail");
    next.status = "down";
    next.incident = { openedAt: next.minute, resolvedAt: null };
    say("Incident opened. The team is alerted and the status page changes.", "incident");
  } else {
    say(`Check failed (${next.failures} of ${FAILURE_THRESHOLD}): unexpected status 503.`, "fail");
    if (state.status === "up" && next.failures >= FAILURE_THRESHOLD) next.queue = [{ ok: false, confirmation: true }, ...rest];
  }
  return next;
}

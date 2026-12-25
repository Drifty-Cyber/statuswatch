import { describe, expect, it } from "vitest";
import { initialSimulation, simulate, STRIP_LENGTH, type Simulation, type SimulationAction } from "./simulation";

/** Applies an action, then every check it queues. */
function run(state: Simulation, type: SimulationAction["type"]): Simulation {
  let next = simulate(state, { type });
  for (let i = 0; next.queue.length > 0 && i < 10; i++) next = simulate(next, { type: "advance" });
  return next;
}
const text = (s: Simulation) => s.log.map((l) => l.text).join(" ");

describe("landing page simulation", () => {
  it("opens no incident for a single failed check", () => {
    const s = run(initialSimulation(), "fail-once");

    expect(s).toMatchObject({ status: "up", incident: null, failures: 0 });
    expect(s.checks.slice(-2).map((c) => c.ok)).toEqual([false, true]);
    expect(text(s)).toContain("no incident, no alert");
  });

  it("confirms after two failures, in the same minute, before opening an incident", () => {
    let s = simulate(initialSimulation(), { type: "take-down" });
    s = simulate(simulate(s, { type: "advance" }), { type: "advance" });
    expect(s).toMatchObject({ status: "up", incident: null, minute: 2, queue: [{ ok: false, confirmation: true }] });

    s = simulate(s, { type: "advance" });
    expect(s).toMatchObject({ status: "down", incident: { openedAt: 2, resolvedAt: null }, queue: [] });
  });

  it("resolves only after two passing checks", () => {
    let s = simulate(run(initialSimulation(), "take-down"), { type: "bring-back" });
    s = simulate(s, { type: "advance" });
    expect(s).toMatchObject({ status: "down", incident: { resolvedAt: null } });

    s = simulate(s, { type: "advance" });
    expect(s).toMatchObject({ status: "up", incident: { openedAt: 2, resolvedAt: 4 } });
  });

  it("ignores actions that make no sense yet, and keeps the strip its length", () => {
    const start = initialSimulation();
    expect(simulate(start, { type: "bring-back" })).toBe(start);
    const busy = simulate(start, { type: "take-down" });
    expect(simulate(busy, { type: "fail-once" })).toBe(busy);

    let s = start;
    for (let i = 0; i < 30; i++) s = run(run(s, "take-down"), "bring-back");
    expect(s.checks).toHaveLength(STRIP_LENGTH);
    expect(new Set([...s.checks, ...s.log].map((x) => x.id)).size).toBe(s.checks.length + s.log.length);
    expect(simulate(s, { type: "reset" })).toEqual(start);
  });
});

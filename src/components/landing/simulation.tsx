"use client";

import { useEffect, useReducer } from "react";
import { initialSimulation, simulate, type Check, type Simulation } from "@/lib/simulation";
import styles from "./landing.module.css";

const STEP_MS = 1300;
const START_MINUTE = 9 * 60 + 12;

function clock(minute: number): string {
  const m = START_MINUTE + minute;
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

function barClass(check: Check): string {
  if (check.ok) return styles.bar;
  return `${styles.bar} ${check.confirmation ? styles.confirm : styles.failed}`;
}

const TODAY = 29;
/** Ticket sales over the last 30 days, before the visitor touches anything. */
const EARLIER_BLIP = 11;

export function OutageSimulation() {
  const [state, dispatch] = useReducer(simulate, undefined, initialSimulation);
  const running = state.queue.length > 0;
  const down = state.status === "down";
  const latest = state.log[state.log.length - 1];

  // One timer per step. It stops by itself when no check is left.
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => dispatch({ type: "advance" }), STEP_MS);
    return () => clearTimeout(timer);
  }, [running, state.nextId]);

  return (
    <div className={styles.sim}>
      <div className={styles.controls}>
        <button
          type="button"
          className={styles.primary}
          aria-disabled={running}
          onClick={() => dispatch({ type: down ? "bring-back" : "take-down" })}
        >
          {down ? "Bring ticket sales back" : "Take ticket sales down"}
        </button>
        <button type="button" className={styles.secondary} aria-disabled={running || down} onClick={() => dispatch({ type: "fail-once" })}>
          Fail just one check
        </button>
        <button type="button" className={styles.textButton} onClick={() => dispatch({ type: "reset" })}>
          Start again
        </button>
        <p className={styles.simNote}>Simulation. It runs in your browser on sample data; one minute takes about a second.</p>
      </div>

      <div className={styles.minuteStrip} role="img" aria-label={stripLabel(state)}>
        {state.checks.map((check) => (
          <span key={check.id} className={barClass(check)} />
        ))}
      </div>
      <div className={styles.axis}>
        <span>Ticket sales, one bar per check</span>
        <span>{running ? "Checking" : `Now, ${clock(state.minute)}`}</span>
      </div>

      <p className={styles.srOnly} role="status">
        {latest.text}
      </p>

      <div className={styles.views}>
        <section aria-labelledby="sim-team">
          <h3 id="sim-team" className={styles.viewTitle}>
            What the team sees
          </h3>
          <ol className={styles.log} tabIndex={0} aria-label="Event log, newest first">
            {state.log
              .slice(-7)
              .reverse()
              .map((entry) => (
                <li key={entry.id} data-tone={entry.tone}>
                  <time>{clock(entry.minute)}</time>
                  <span>{entry.text}</span>
                </li>
              ))}
          </ol>
        </section>
        <section aria-labelledby="sim-public">
          <h3 id="sim-public" className={styles.viewTitle}>
            What the public sees
          </h3>
          <PublicPage state={state} />
        </section>
      </div>
    </div>
  );
}

function stripLabel(state: Simulation): string {
  const failed = state.checks.filter((c) => !c.ok).length;
  return failed === 0 ? `The last ${state.checks.length} checks all passed.` : `${failed} of the last ${state.checks.length} checks failed.`;
}

function PublicPage({ state }: { state: Simulation }) {
  const down = state.status === "down";
  const { incident } = state;

  return (
    <div className={styles.notice}>
      <p className={styles.noticeName}>Ostrel Ferries</p>
      <p className={styles.banner} data-down={down}>
        <span aria-hidden className={styles.mark}>
          {down ? "!" : "✓"}
        </span>
        {down ? "Some systems are having problems" : "All systems operational"}
      </p>
      <dl className={styles.components}>
        <div>
          <dt>Ticket sales</dt>
          <dd>{down ? "Down" : "Operational"}</dd>
          <dd className={styles.month} aria-hidden>
            {Array.from({ length: TODAY + 1 }, (_, day) => (
              <span
                key={day}
                className={`${styles.bar} ${day === TODAY && incident ? styles.failed : day === EARLIER_BLIP ? styles.blip : ""}`}
              />
            ))}
          </dd>
        </div>
        <div>
          <dt>Timetable</dt>
          <dd>Operational</dd>
          <dd className={styles.month} aria-hidden>
            {Array.from({ length: TODAY + 1 }, (_, day) => (
              <span key={day} className={styles.bar} />
            ))}
          </dd>
        </div>
      </dl>
      <div className={styles.incident}>
        {incident ? (
          <>
            <p>
              <strong>Ticket sales is down</strong>
            </p>
            {incident.resolvedAt !== null ? (
              <p>
                Resolved: recovered after about {incident.resolvedAt - incident.openedAt} min. <time>{clock(incident.resolvedAt)}</time>
              </p>
            ) : null}
            <p>
              Investigating: we are investigating degraded availability. <time>{clock(incident.openedAt)}</time>
            </p>
          </>
        ) : (
          <p>No incidents reported.</p>
        )}
      </div>
    </div>
  );
}

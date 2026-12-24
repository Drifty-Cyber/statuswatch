import "server-only";
import { enqueueAlerts, type AlertEvent } from "../alerts/outbox";
import { config } from "../config";
import { T, type Db } from "../db";
import type { ProbeResult } from "../net/prober";
import { raw, sql } from "../sql";
import { TenantDb } from "../tenancy";

type MonitorState = {
  id: number;
  name: string;
  status: "pending" | "up" | "down";
  is_public: boolean;
  is_paused: boolean;
  is_flapping: boolean;
  consecutive_failures: number;
  consecutive_successes: number;
  failure_threshold: number;
  recovery_threshold: number;
  lease: Date | null;
};

type Event = { event: AlertEvent; incidentId: number; incidentStatus: string };

export type Recorded = { status: string; confirmationQueued: boolean; events: AlertEvent[] };

/**
 * Turns one probe result into stored history, monitor state, incidents and owed alerts
 * (ADR 0006), all in one transaction: either every consequence of a check is saved or none is.
 * Returns null when the monitor was deleted or paused, or the claim was lost, while the check ran.
 */
export function recordResult(
  root: Db,
  monitor: { id: number; organizationId: number },
  result: ProbeResult,
  options: { scheduledFor: Date | null; confirmation: boolean; at: Date; lease?: Date },
): Promise<Recorded | null> {
  const { at, confirmation } = options;

  return new TenantDb(root, monitor.organizationId).tx(async (db) => {
    // Row lock: a scheduled check and a confirmation finishing together cannot race.
    const [m] = await db.query<MonitorState>(sql`
      SELECT id, name, status, is_public, is_paused, is_flapping, consecutive_failures, consecutive_successes, failure_threshold, recovery_threshold,
             ${raw(confirmation ? "confirm_claimed_until" : "claimed_until")} AS lease
      FROM ${T.monitors} WHERE id = ${monitor.id} AND organization_id = ${db.org} FOR UPDATE`);
    if (!m || m.is_paused) return null;
    // The claim was lost meanwhile (it ran out, or another result settled the question): too late to count.
    if (options.lease && m.lease?.getTime() !== options.lease.getTime()) return null;

    await db.exec(sql`
      INSERT INTO ${T.check_results} (monitor_id, organization_id, checked_at, scheduled_for, ok, status_code, response_time_ms, error, is_confirmation)
      VALUES (${m.id}, ${db.org}, ${at}, ${options.scheduledFor}, ${result.ok}, ${result.statusCode}, ${result.responseTimeMs}, ${result.error}, ${confirmation})`);

    if (result.ok) {
      m.consecutive_successes++;
      m.consecutive_failures = 0;
    } else {
      m.consecutive_failures++;
      m.consecutive_successes = 0;
    }

    let events: Event[] = [];
    let needsConfirmation = false;

    if (result.ok) {
      if (m.status === "pending") {
        await transition(db, m, "up", at);
      } else if (m.status === "down" && m.consecutive_successes >= m.recovery_threshold) {
        await transition(db, m, "up", at);
        events.push(...(await resolveIncident(db, m, at, result)));
      }
    } else if (m.status !== "down" && !(await inMaintenance(db, m.id, at))) {
      if (confirmation) {
        await transition(db, m, "down", at);
        events.push(await openIncident(db, m, at, result));
      } else if (m.consecutive_failures >= m.failure_threshold) {
        needsConfirmation = true;
      }
    }

    events = await applyFlapping(db, m, at, events);

    await db.exec(sql`
      UPDATE ${T.monitors} SET
        status = ${m.status}, is_flapping = ${m.is_flapping},
        consecutive_failures = ${m.consecutive_failures}, consecutive_successes = ${m.consecutive_successes},
        last_checked_at = ${at}, last_response_ms = ${result.responseTimeMs}, last_error = ${result.ok ? null : result.error},
        claimed_until = CASE WHEN ${confirmation}::boolean THEN claimed_until ELSE NULL END,
        confirm_due_at = ${needsConfirmation ? at : null},
        confirm_claimed_until = NULL
      WHERE id = ${m.id} AND organization_id = ${db.org}`);

    // The outbox rows commit together with the incident, so an alert can be late but never lost.
    for (const e of events) await enqueueAlerts(db, e.incidentId, e.event, at);

    return { status: m.status, confirmationQueued: needsConfirmation, events: events.map((e) => e.event) };
  });
}

async function transition(db: TenantDb, m: MonitorState, to: "up" | "down", at: Date): Promise<void> {
  const from = m.status;
  m.status = to;
  // Pending to up is the first result, not a real change; it does not count towards flapping.
  if (from === "pending") return;
  await db.exec(sql`
    INSERT INTO ${T.state_changes} (monitor_id, organization_id, from_status, to_status, changed_at) VALUES (${m.id}, ${db.org}, ${from}, ${to}, ${at})`);
}

async function inMaintenance(db: TenantDb, monitorId: number, at: Date): Promise<boolean> {
  const rows = await db.query(sql`
    SELECT 1 FROM ${T.maintenance_windows} w JOIN ${T.maintenance_window_monitors} wm ON wm.maintenance_window_id = w.id
    WHERE w.organization_id = ${db.org} AND wm.monitor_id = ${monitorId} AND w.starts_at <= ${at} AND w.ends_at > ${at} LIMIT 1`);
  return rows.length > 0;
}

function addUpdate(db: TenantDb, incidentId: number, status: string, kind: string, message: string, at: Date): Promise<number> {
  return db.exec(sql`
    INSERT INTO ${T.incident_updates} (incident_id, organization_id, status, kind, message, created_at)
    VALUES (${incidentId}, ${db.org}, ${status}, ${kind}, ${message}, ${at})`);
}

async function openAutoIncident(db: TenantDb, monitorId: number) {
  const [row] = await db.query<{ id: number; status: string; started_at: Date }>(sql`
    SELECT id, status, started_at FROM ${T.incidents}
    WHERE organization_id = ${db.org} AND monitor_id = ${monitorId} AND source = 'auto' AND resolved_at IS NULL FOR UPDATE`);
  return row;
}

async function openIncident(db: TenantDb, m: MonitorState, at: Date, result: ProbeResult): Promise<Event> {
  const existing = await openAutoIncident(db, m.id);
  if (existing) return { event: "opened", incidentId: existing.id, incidentStatus: existing.status };

  const [incident] = await db.query<{ id: number }>(sql`
    INSERT INTO ${T.incidents} (organization_id, monitor_id, title, status, impact, source, is_public, started_at)
    VALUES (${db.org}, ${m.id}, ${`${m.name} is down`}, 'investigating', 'major', 'auto', ${m.is_public}, ${at}) RETURNING id`);
  await addUpdate(db, incident.id, "investigating", "opened", `Automatic checks failed and a confirmation check agreed: ${result.error ?? "check failed"}.`, at);
  return { event: "opened", incidentId: incident.id, incidentStatus: "investigating" };
}

async function resolveIncident(db: TenantDb, m: MonitorState, at: Date, result: ProbeResult): Promise<Event[]> {
  const incident = await openAutoIncident(db, m.id);
  if (!incident) return [];

  await db.exec(sql`UPDATE ${T.incidents} SET status = 'resolved', resolved_at = ${at} WHERE id = ${incident.id} AND organization_id = ${db.org}`);
  const minutes = Math.max(1, Math.round(Math.abs(at.getTime() - incident.started_at.getTime()) / 60_000));
  const speed = result.responseTimeMs === null ? "" : `, responding in ${result.responseTimeMs} ms`;
  await addUpdate(db, incident.id, "resolved", "resolved", `Recovered after about ${minutes} min${speed}.`, at);
  return [{ event: "resolved", incidentId: incident.id, incidentStatus: "resolved" }];
}

/**
 * Nagios-style flap detection over a time window. Once flapping, open and resolve alerts
 * are suppressed until the monitor is quiet for a full window. Then the state it settled in is
 * announced, because the alerts that would have said so were held back.
 */
async function applyFlapping(db: TenantDb, m: MonitorState, at: Date, events: Event[]): Promise<Event[]> {
  const { threshold, windowMinutes } = config().flapping;
  const since = new Date(at.getTime() - windowMinutes * 60_000);
  const [{ changes }] = await db.query<{ changes: number }>(sql`
    SELECT count(*) AS changes FROM ${T.state_changes} WHERE organization_id = ${db.org} AND monitor_id = ${m.id} AND changed_at > ${since}`);

  if (!m.is_flapping && changes >= threshold) {
    m.is_flapping = true;
    // The transition that tipped it over is replaced by a single "flapping" alert.
    const last = events.at(-1);
    if (!last) return [];
    await addUpdate(db, last.incidentId, last.incidentStatus, "flapping",
      `This monitor changed state ${changes} times in ${windowMinutes} minutes. Alerts are paused until it is stable.`, at);
    return [{ ...last, event: "flapping" }];
  }

  if (m.is_flapping) {
    // Still flapping: keep the timeline, drop the noise.
    if (changes > 0) return [];
    const settled = await settledEvent(db, m);
    // Maintenance keeps alerts quiet. The flag stays until it ends, so the news is late, not lost.
    if (settled.length > 0 && (await inMaintenance(db, m.id, at))) return [];
    m.is_flapping = false;
    return settled;
  }

  return events;
}

/**
 * What to say once flapping ends: the incident still open, or the end of the last one. The unique
 * index on deliveries drops it for every channel that already had this alert.
 */
async function settledEvent(db: TenantDb, m: MonitorState): Promise<Event[]> {
  const [last] = await db.query<{ id: number; status: string; open: boolean }>(sql`
    SELECT id, status, resolved_at IS NULL AS open FROM ${T.incidents}
    WHERE organization_id = ${db.org} AND monitor_id = ${m.id} AND source = 'auto' ORDER BY id DESC LIMIT 1`);
  // An open incident with the monitor up, or the reverse, was settled by hand: nothing to add.
  if (!last || last.open !== (m.status === "down")) return [];
  return [{ event: last.open ? "opened" : "resolved", incidentId: last.id, incidentStatus: last.status }];
}

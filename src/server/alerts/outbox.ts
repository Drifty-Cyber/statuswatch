import "server-only";
import { config } from "../config";
import { T } from "../db";
import { HttpError } from "../http";
import { report } from "../log";
import { enforceLimits } from "../rate-limit";
import type { Services } from "../services";
import { raw, sql, type Sql } from "../sql";
import { TenantDb } from "../tenancy";
import { describeError, sendAlert, type AlertChannelRow, type AlertIncident, type AlertOrganization } from "./sender";

export type AlertEvent = "opened" | "resolved" | "flapping";

type Claimed = { id: number; organization_id: number; alert_channel_id: number; incident_id: number; event: AlertEvent; attempts: number };
type Counts = { sent: number; retried: number; failed: number; skipped: number; postponed: number };

const PARALLEL = 5;

/**
 * One pending delivery per enabled channel. Call it inside the transaction that changes the
 * incident, so the alert exists exactly when the change does. The unique index on
 * (channel, incident, event) makes a repeat a no-op (ADR 0008).
 */
export async function enqueueAlerts(db: TenantDb, incidentId: number, event: AlertEvent, now: Date): Promise<number> {
  return db.exec(sql`
    INSERT INTO ${T.alert_deliveries} (organization_id, alert_channel_id, incident_id, event, next_attempt_at)
    SELECT ${db.org}::bigint, id, ${incidentId}::bigint, ${event}::varchar, ${now}::timestamptz
    FROM ${T.alert_channels} WHERE organization_id = ${db.org} AND enabled
    ON CONFLICT (alert_channel_id, incident_id, event) DO NOTHING`);
}

/**
 * Sends what is due. Safe to run from several instances at once: each row is leased to one
 * caller, and a result is only recorded while that lease's attempt is still the latest.
 */
export async function deliverDueAlerts(services: Services, opts: { limit?: number; stopStartingAt?: number } = {}): Promise<Counts> {
  const { maxAttempts, leaseSeconds, expireHours } = config().alerts;
  const counts: Counts = { sent: 0, retried: 0, failed: 0, skipped: 0, postponed: 0 };
  const stopStartingAt = opts.stopStartingAt ?? Date.now() + 45_000;
  const tooLate = () => Date.now() >= stopStartingAt;

  // A sender that died on the last attempt leaves a row nobody may claim again.
  const now = new Date();
  counts.failed += await services.db.exec(sql`
    UPDATE ${T.alert_deliveries}
    SET status = 'failed', claimed_until = NULL, last_error = COALESCE(last_error, 'The sender stopped before finishing.')
    WHERE status = 'pending' AND attempts >= ${maxAttempts} AND (claimed_until IS NULL OR claimed_until < ${now})`);
  counts.failed += await services.db.exec(sql`
    UPDATE ${T.alert_deliveries} SET status = 'failed', claimed_until = NULL, last_error = 'Not sent in time.'
    WHERE status = 'pending' AND created_at < ${new Date(now.getTime() - expireHours * 3_600_000)} AND (claimed_until IS NULL OR claimed_until < ${now})`);

  let remaining = opts.limit ?? 50;
  while (remaining > 0 && !tooLate()) {
    // Claim only what starts right away, so a lease does not run out while a row waits its turn.
    const claimedAt = new Date();
    const due = (a: Sql) => sql`${a}.status = 'pending' AND ${a}.next_attempt_at <= ${claimedAt}
      AND (${a}.claimed_until IS NULL OR ${a}.claimed_until < ${claimedAt}) AND ${a}.attempts < ${maxAttempts}`;
    const rows = await services.db.query<Claimed>(sql`
      WITH due AS MATERIALIZED ( -- Exactly once: see pick() in monitoring/dispatcher.ts.
        -- Organisations take turns, the freshest news first, so long backlogs cannot delay another's alert.
        SELECT p.id FROM ${T.alert_deliveries} p
        JOIN (
          SELECT w.id, row_number() OVER (PARTITION BY w.organization_id ORDER BY w.next_attempt_at, w.id) AS turn
          FROM ${T.alert_deliveries} w WHERE ${due(raw("w"))}
        ) q ON q.id = p.id
        WHERE ${due(raw("p"))}
        ORDER BY q.turn, p.next_attempt_at DESC, p.id LIMIT ${Math.min(PARALLEL, remaining)}
        FOR UPDATE OF p SKIP LOCKED
      )
      UPDATE ${T.alert_deliveries} AS d
      SET attempts = d.attempts + 1, claimed_until = ${new Date(claimedAt.getTime() + leaseSeconds * 1000)}
      FROM due
      WHERE d.id = due.id
      RETURNING d.id, d.organization_id, d.alert_channel_id, d.incident_id, d.event, d.attempts`);
    if (rows.length === 0) break;
    remaining -= rows.length;

    await Promise.all(
      rows.map((row) =>
        // If even recording the result fails, the lease runs out and the row is picked up again.
        deliver(services, row, tooLate, counts).catch((error) => report(error, `alert delivery ${row.id}`)),
      ),
    );
  }
  return counts;
}

// Not `counts.sent += await ...`: that reads the old total before waiting, and parallel sends lose counts.
function tally(counts: Counts, key: keyof Counts, rows: number): void {
  counts[key] += rows;
}

async function withinAllowance(services: Services, organizationId: number): Promise<boolean> {
  try {
    await enforceLimits(services.db, [{ key: `alerts:org:${organizationId}`, max: config().alerts.maxPerOrgHour, seconds: 3600 }], new Date());
    return true;
  } catch (error) {
    if (error instanceof HttpError) return false;
    throw error;
  }
}

async function deliver(services: Services, row: Claimed, tooLate: () => boolean, counts: Counts): Promise<void> {
  const db = new TenantDb(services.db, row.organization_id);
  const mine = sql`id = ${row.id} AND organization_id = ${db.org} AND status = 'pending' AND attempts = ${row.attempts}`;

  try {
    const [channel] = await db.query<AlertChannelRow & { enabled: boolean }>(sql`
      SELECT type, config, enabled FROM ${T.alert_channels} WHERE id = ${row.alert_channel_id} AND organization_id = ${db.org}`);
    const [incident] = await db.query<AlertIncident>(sql`
      SELECT id, title, started_at, resolved_at FROM ${T.incidents} WHERE id = ${row.incident_id} AND organization_id = ${db.org}`);
    const [organization] = await db.query<AlertOrganization>(sql`
      SELECT id, name, slug FROM ${T.organizations} WHERE id = ${db.org}`);

    if (!channel?.enabled || !incident || !organization) {
      tally(counts, "skipped", await db.exec(sql`UPDATE ${T.alert_deliveries} SET status = 'skipped', claimed_until = NULL WHERE ${mine}`));
      return;
    }
    if (tooLate()) {
      await db.exec(sql`UPDATE ${T.alert_deliveries} SET attempts = attempts - 1, claimed_until = NULL WHERE ${mine}`);
      return;
    }
    if (!(await withinAllowance(services, row.organization_id))) {
      const later = new Date(Date.now() + config().alerts.postponeSeconds * 1000);
      tally(counts, "postponed", await db.exec(sql`
        UPDATE ${T.alert_deliveries} SET attempts = attempts - 1, claimed_until = NULL, next_attempt_at = ${later} WHERE ${mine}`));
      return;
    }
    await sendAlert(services, channel, incident, row.event, organization);
  } catch (error) {
    const { maxAttempts, backoffSeconds } = config().alerts;
    const message = describeError(error);
    if (row.attempts >= maxAttempts) {
      tally(counts, "failed", await db.exec(sql`
        UPDATE ${T.alert_deliveries} SET status = 'failed', claimed_until = NULL, last_error = ${message} WHERE ${mine}`));
    } else {
      const wait = backoffSeconds[row.attempts - 1] ?? backoffSeconds.at(-1) ?? 60;
      tally(counts, "retried", await db.exec(sql`
        UPDATE ${T.alert_deliveries}
        SET next_attempt_at = ${new Date(Date.now() + wait * 1000)}, claimed_until = NULL, last_error = ${message} WHERE ${mine}`));
    }
    return;
  }

  // Outside the try: a failure to record a sent alert must not be treated as a failure to send it.
  tally(counts, "sent", await db.exec(sql`
    UPDATE ${T.alert_deliveries} SET status = 'sent', sent_at = ${new Date()}, claimed_until = NULL, last_error = NULL WHERE ${mine}`));
}

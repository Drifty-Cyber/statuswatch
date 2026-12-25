import "server-only";
import { config } from "../config";
import { T, type Db } from "../db";
import { pruneLimits } from "../rate-limit";
import { sql, type Sql } from "../sql";

/*
 * Raw results -> hourly -> daily (ADR 0007). Each step is an idempotent upsert over a
 * trailing window, so reruns are safe and late rows are absorbed. Cross-tenant by design.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export async function runRollups(db: Db, now: Date, trailingHours = 3, trailingDays = 2): Promise<{ hourly: number; daily: number }> {
  const currentHour = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  const hourFrom = new Date(currentHour.getTime() - trailingHours * HOUR_MS);
  const dayFrom = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS - trailingDays * DAY_MS);

  return db.tx(async (tx) => {
    // Transaction-scoped, so it is safe behind a transaction pooler and released on failure.
    const [{ locked }] = await tx.query<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(hashtext(${`${config().schema}:rollups`})) AS locked`,
    );
    if (!locked) return { hourly: 0, daily: 0 };

    // Complete hours only. Confirmation checks are excluded so a retry does not double-count.
    const hourly = await tx.exec(sql`
      INSERT INTO ${T.check_rollups} (monitor_id, organization_id, period, bucket_start, checks, failures, total_ms, avg_ms, max_ms)
      SELECT monitor_id, organization_id, 'hour', date_trunc('hour', checked_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
             count(*), sum(CASE WHEN ok THEN 0 ELSE 1 END), sum(coalesce(response_time_ms, 0)),
             coalesce(round(avg(response_time_ms)), 0), coalesce(max(response_time_ms), 0)
      FROM ${T.check_results}
      WHERE checked_at >= ${hourFrom} AND checked_at < ${currentHour} AND is_confirmation = false
      GROUP BY 1, 2, 4
      ON CONFLICT (monitor_id, period, bucket_start) DO UPDATE SET
        checks = EXCLUDED.checks, failures = EXCLUDED.failures, total_ms = EXCLUDED.total_ms,
        avg_ms = EXCLUDED.avg_ms, max_ms = EXCLUDED.max_ms`);

    // Days from hourly rows, including today so far (recomputed on every run).
    const daily = await tx.exec(sql`
      INSERT INTO ${T.check_rollups} (monitor_id, organization_id, period, bucket_start, checks, failures, total_ms, avg_ms, max_ms)
      SELECT monitor_id, organization_id, 'day', date_trunc('day', bucket_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
             sum(checks), sum(failures), sum(total_ms),
             CASE WHEN sum(checks) > 0 THEN round(sum(total_ms)::numeric / sum(checks)) ELSE 0 END, max(max_ms)
      FROM ${T.check_rollups}
      WHERE period = 'hour' AND bucket_start >= ${dayFrom} AND bucket_start < ${currentHour}
      GROUP BY 1, 2, 4
      ON CONFLICT (monitor_id, period, bucket_start) DO UPDATE SET
        checks = EXCLUDED.checks, failures = EXCLUDED.failures, total_ms = EXCLUDED.total_ms,
        avg_ms = EXCLUDED.avg_ms, max_ms = EXCLUDED.max_ms`);

    return { hourly, daily };
  });
}

/** Deletes expired history in small batches to keep locks and WAL bursts short. */
export async function pruneHistory(db: Db, now: Date): Promise<{ raw: number; hourly: number; daily: number; state_changes: number }> {
  const { retention } = config();
  const batch = retention.batchSize;
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS);

  const prune = async (table: Sql, where: Sql): Promise<number> => {
    let total = 0;
    let deleted: number;
    do {
      deleted = await db.exec(sql`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ${batch})`);
      total += deleted;
    } while (deleted === batch);
    return total;
  };

  const counts = {
    raw: await prune(T.check_results, sql`checked_at < ${before(retention.rawDays)}`),
    hourly: await prune(T.check_rollups, sql`period = 'hour' AND bucket_start < ${before(retention.hourlyDays)}`),
    daily: await prune(T.check_rollups, sql`period = 'day' AND bucket_start < ${before(retention.dailyDays)}`),
    state_changes: await prune(T.state_changes, sql`changed_at < ${before(retention.stateChangeDays)}`),
  };

  await prune(T.api_tokens, sql`expires_at <= ${now}`);
  await prune(T.invitations, sql`expires_at < ${before(30)}`);
  await pruneLimits(db, now);

  return counts;
}

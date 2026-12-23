import "server-only";
import { config } from "../config";
import { T } from "../db";
import { sql } from "../sql";
import type { TenantDb } from "../tenancy";

/*
 * Read side for dashboards and status pages. Every statement is scoped to the
 * organisation, so an id from elsewhere simply has no rows.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type Uptime = { uptime: number | null; avg_ms: number | null; checks: number };
export type Range = "24h" | "7d" | "30d";
export type SeriesPoint = { t: string; avg_ms: number | null; max_ms: number | null; checks: number; failures: number };
export type DayBar = { date: string; uptime: number | null };

const percent = (checks: number, failures: number, decimals: number): number => {
  const scale = 10 ** decimals;
  return Math.round(100 * (1 - failures / checks) * scale) / scale;
};

/**
 * Uptime and average response since a time. Windows inside the raw retention come from raw
 * results; older ones from hourly rollups for complete hours plus the raw tail.
 */
export async function uptimeSince(db: TenantDb, ids: number[], since: Date, now: Date): Promise<Map<number, Uptime>> {
  const out = new Map<number, Uptime>();
  if (ids.length === 0) return out;

  const rawFrom = new Date(Math.floor((now.getTime() - config().retention.rawDays * DAY_MS) / HOUR_MS) * HOUR_MS);
  type Row = { monitor_id: number; checks: number; failures: number; total_ms: number };

  const rows =
    since >= rawFrom
      ? await db.query<Row>(sql`
          SELECT monitor_id, count(*) AS checks, sum(CASE WHEN ok THEN 0 ELSE 1 END) AS failures,
                 sum(coalesce(response_time_ms, 0)) AS total_ms
          FROM ${T.check_results}
          WHERE organization_id = ${db.org} AND monitor_id = ANY(${ids}::bigint[]) AND checked_at >= ${since} AND is_confirmation = false
          GROUP BY monitor_id`)
      : await db.query<Row>(sql`
          SELECT monitor_id, sum(checks) AS checks, sum(failures) AS failures, sum(total_ms) AS total_ms FROM (
            SELECT monitor_id, checks, failures, total_ms FROM ${T.check_rollups}
            WHERE organization_id = ${db.org} AND period = 'hour' AND monitor_id = ANY(${ids}::bigint[])
              AND bucket_start >= ${since} AND bucket_start < ${rawFrom}
            UNION ALL
            SELECT monitor_id, 1, CASE WHEN ok THEN 0 ELSE 1 END, coalesce(response_time_ms, 0) FROM ${T.check_results}
            WHERE organization_id = ${db.org} AND monitor_id = ANY(${ids}::bigint[]) AND checked_at >= ${rawFrom} AND is_confirmation = false
          ) t GROUP BY monitor_id`);

  for (const row of rows) {
    const checks = Number(row.checks);
    out.set(row.monitor_id, {
      uptime: checks > 0 ? percent(checks, Number(row.failures), 3) : null,
      avg_ms: checks > 0 ? Math.round(Number(row.total_ms) / checks) : null,
      checks,
    });
  }
  return out;
}

/** Chart series: 24h from raw rows in 10-minute bins, 7d and 30d from hourly rollups. */
export async function series(db: TenantDb, monitorId: number, range: Range, now: Date): Promise<SeriesPoint[]> {
  type Row = { t: Date; avg_ms: number | null; max_ms: number | null; checks: number; failures: number };
  const since = new Date(now.getTime() - (range === "24h" ? 1 : range === "7d" ? 7 : 30) * DAY_MS);

  const rows =
    range === "24h"
      ? await db.query<Row>(sql`
          SELECT date_bin('10 minutes', checked_at, TIMESTAMPTZ '2000-01-01 00:00:00+00') AS t,
                 avg(response_time_ms) AS avg_ms, max(response_time_ms) AS max_ms,
                 count(*) AS checks, sum(CASE WHEN ok THEN 0 ELSE 1 END) AS failures
          FROM ${T.check_results}
          WHERE organization_id = ${db.org} AND monitor_id = ${monitorId} AND checked_at >= ${since} AND is_confirmation = false
          GROUP BY 1 ORDER BY 1`)
      : await db.query<Row>(sql`
          SELECT bucket_start AS t, avg_ms, max_ms, checks, failures
          FROM ${T.check_rollups}
          WHERE organization_id = ${db.org} AND monitor_id = ${monitorId} AND period = 'hour' AND bucket_start >= ${since}
          ORDER BY bucket_start`);

  return rows.map((r) => ({
    t: r.t.toISOString(),
    avg_ms: r.avg_ms === null ? null : Math.round(Number(r.avg_ms)),
    max_ms: r.max_ms === null ? null : Number(r.max_ms),
    checks: Number(r.checks),
    failures: Number(r.failures),
  }));
}

/** One entry per UTC day for the status page bars, oldest first. */
export async function dailyBars(db: TenantDb, ids: number[], now: Date, days = 90): Promise<Map<number, DayBar[]>> {
  const out = new Map<number, DayBar[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return out;

  const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  const from = today - (days - 1) * DAY_MS;
  const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  type Counts = { monitor_id: number; checks: number; failures: number };

  const rolled = await db.query<Counts & { bucket_start: Date }>(sql`
    SELECT monitor_id, bucket_start, checks, failures FROM ${T.check_rollups}
    WHERE organization_id = ${db.org} AND period = 'day' AND monitor_id = ANY(${ids}::bigint[]) AND bucket_start >= ${new Date(from)}`);
  const byDay = new Map(rolled.map((r) => [`${r.monitor_id}|${dateOf(r.bucket_start.getTime())}`, r]));

  // Today's day bucket lags behind until the next rollup run, so it is read from raw rows.
  const raw = await db.query<Counts>(sql`
    SELECT monitor_id, count(*) AS checks, sum(CASE WHEN ok THEN 0 ELSE 1 END) AS failures FROM ${T.check_results}
    WHERE organization_id = ${db.org} AND monitor_id = ANY(${ids}::bigint[]) AND checked_at >= ${new Date(today)} AND is_confirmation = false
    GROUP BY monitor_id`);
  const todayRaw = new Map(raw.map((r) => [r.monitor_id, r]));

  for (const [id, bars] of out) {
    for (let day = from; day <= today; day += DAY_MS) {
      const date = dateOf(day);
      const row = day === today ? todayRaw.get(id) : byDay.get(`${id}|${date}`);
      const checks = row ? Number(row.checks) : 0;
      bars.push({ date, uptime: row && checks > 0 ? percent(checks, Number(row.failures), 2) : null });
    }
  }
  return out;
}

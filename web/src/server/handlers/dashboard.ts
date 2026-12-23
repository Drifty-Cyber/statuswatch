import "server-only";
import { T } from "../db";
import { ok, type ApiResponse, type TenantCtx } from "../http";
import { uptimeSince } from "../monitoring/stats";
import { sql } from "../sql";

const DAY_MS = 86_400_000;

type MonitorRow = {
  id: number;
  name: string;
  type: string;
  status: "pending" | "up" | "down";
  is_paused: boolean;
  is_flapping: boolean;
  last_response_ms: number | null;
  last_checked_at: Date | null;
};

export async function show({ tenant, now }: TenantCtx): Promise<ApiResponse> {
  const { db } = tenant;
  const monitors = await db.query<MonitorRow>(sql`
    SELECT id, name, type, status, is_paused, is_flapping, last_response_ms, last_checked_at
    FROM ${T.monitors} WHERE organization_id = ${db.org} ORDER BY name, id`);
  const ids = monitors.map((m) => m.id);
  const day = await uptimeSince(db, ids, new Date(now.getTime() - DAY_MS), now);
  const month = await uptimeSince(db, ids, new Date(now.getTime() - 30 * DAY_MS), now);

  const counts = { up: 0, down: 0, pending: 0, paused: 0 };
  for (const m of monitors) counts[m.is_paused ? "paused" : m.status]++;

  let checks = 0;
  let weighted = 0;
  for (const row of day.values()) {
    checks += row.checks;
    if (row.uptime !== null) weighted += row.uptime * row.checks;
  }

  const open = await db.query<{ id: number; title: string; impact: string; status: string; started_at: Date; monitor: string | null }>(sql`
    SELECT i.id, i.title, i.impact, i.status, i.started_at, m.name AS monitor
    FROM ${T.incidents} i LEFT JOIN ${T.monitors} m ON m.id = i.monitor_id AND m.organization_id = ${db.org}
    WHERE i.organization_id = ${db.org} AND i.resolved_at IS NULL
    ORDER BY i.started_at DESC, i.id DESC LIMIT 20`);

  return ok({
    counts,
    uptime_24h: checks > 0 ? Math.round((weighted / checks) * 1000) / 1000 : null,
    checks_24h: checks,
    open_incidents: open.map((i) => ({ ...i, started_at: i.started_at.toISOString() })),
    monitors: monitors.map((m) => ({
      id: m.id,
      name: m.name,
      type: m.type,
      status: m.is_paused ? "paused" : m.status,
      is_flapping: m.is_flapping,
      last_response_ms: m.last_response_ms,
      last_checked_at: m.last_checked_at?.toISOString() ?? null,
      uptime_24h: day.get(m.id)?.uptime ?? null,
      uptime_30d: month.get(m.id)?.uptime ?? null,
      avg_ms_24h: day.get(m.id)?.avg_ms ?? null,
    })),
  });
}

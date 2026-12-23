import "server-only";
import { T } from "../db";
import { notFound, type ApiResponse, type Ctx } from "../http";
import { dailyBars, uptimeSince } from "../monitoring/stats";
import { sql } from "../sql";
import { TenantDb } from "../tenancy";
import type { ComponentStatus, Overall } from "@/lib/format";
import type { StatusPage } from "@/lib/types";

/*
 * The public status page. Anonymous, rate-limited, cached briefly, and built from an
 * allowlist of fields: no URLs, hosts, ports, errors or private rows.
 */

const CACHE_SECONDS = 30;
const CACHE_ENTRIES = 500;
const DAY_MS = 86_400_000;
const SLUG = /^[a-z0-9-]{1,60}$/;

type Organization = { id: number; name: string; status_page_title: string | null };

const cache = new Map<number, { expires: number; payload: StatusPage }>();

export function clearStatusPageCache(): void {
  cache.clear();
}

export async function show(ctx: Ctx): Promise<ApiResponse> {
  const slug = ctx.params.slug;
  if (!SLUG.test(slug)) throw notFound();

  // Checked on every request, so making a page private takes effect at once despite the cache.
  const [organization] = await ctx.services.db.query<Organization>(sql`
    SELECT id, name, status_page_title FROM ${T.organizations} WHERE slug = ${slug} AND status_page_public = true`);
  if (!organization) throw notFound();

  const now = ctx.now.getTime();
  let entry = cache.get(organization.id);
  if (!entry || entry.expires <= now) {
    const payload = await build(new TenantDb(ctx.services.db, organization.id), organization, ctx.now);
    entry = { expires: now + CACHE_SECONDS * 1000, payload };
    cache.delete(organization.id);
    if (cache.size >= CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(organization.id, entry);
  }

  return {
    status: 200,
    // A copy, because server pages receive this object directly.
    body: { data: structuredClone(entry.payload) },
    headers: { "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
  };
}

type IncidentRow = {
  id: number;
  title: string;
  status: string;
  impact: string;
  source: "auto" | "manual";
  started_at: Date;
  resolved_at: Date | null;
};

async function build(db: TenantDb, organization: Organization, now: Date): Promise<StatusPage> {
  const monitors = await db.query<{ id: number; name: string; status: string; is_paused: boolean }>(sql`
    SELECT id, name, status, is_paused FROM ${T.monitors}
    WHERE organization_id = ${db.org} AND is_public = true ORDER BY name, id`);
  const ids = monitors.map((m) => m.id);
  const bars = await dailyBars(db, ids, now, 90);
  const uptime90 = await uptimeSince(db, ids, new Date(now.getTime() - 90 * DAY_MS), now);

  const active = await db.query<{ monitor_id: number }>(sql`
    SELECT wm.monitor_id FROM ${T.maintenance_window_monitors} wm
    JOIN ${T.maintenance_windows} w ON w.id = wm.maintenance_window_id AND w.organization_id = ${db.org}
    WHERE wm.organization_id = ${db.org} AND w.starts_at <= ${now} AND w.ends_at > ${now}`);
  const inMaintenance = new Set(active.map((r) => r.monitor_id));

  const components = monitors.map((m) => {
    const status: ComponentStatus = m.is_paused
      ? "unknown"
      : inMaintenance.has(m.id)
        ? "maintenance"
        : m.status === "down" || m.status === "up"
          ? m.status
          : "unknown";
    return { id: m.id, name: m.name, status, uptime_90d: uptime90.get(m.id)?.uptime ?? null, days: bars.get(m.id) ?? [] };
  });

  // An automatic title names its monitor, so it is hidden once that monitor is made private.
  const visible = sql`i.organization_id = ${db.org} AND i.is_public = true AND NOT (i.source = 'auto' AND EXISTS (
    SELECT 1 FROM ${T.monitors} m WHERE m.id = i.monitor_id AND m.organization_id = ${db.org} AND m.is_public = false))`;
  const open = await db.query<IncidentRow>(sql`
    SELECT i.id, i.title, i.status, i.impact, i.source, i.started_at, i.resolved_at FROM ${T.incidents} i
    WHERE ${visible} AND i.resolved_at IS NULL ORDER BY i.started_at DESC, i.id DESC`);
  const recent = await db.query<IncidentRow>(sql`
    SELECT i.id, i.title, i.status, i.impact, i.source, i.started_at, i.resolved_at FROM ${T.incidents} i
    WHERE ${visible} AND i.resolved_at IS NOT NULL AND i.started_at >= ${new Date(now.getTime() - 14 * DAY_MS)}
    ORDER BY i.started_at DESC, i.id DESC LIMIT 20`);

  const listed = [...open, ...recent].map((i) => i.id);
  const updates = await db.query<{ incident_id: number; status: string; kind: string; message: string; created_at: Date }>(sql`
    SELECT incident_id, status, kind, message, created_at FROM ${T.incident_updates}
    WHERE organization_id = ${db.org} AND incident_id = ANY(${listed}::bigint[]) ORDER BY created_at, id`);
  const byIncident = Map.groupBy(updates, (u) => u.incident_id);

  const present = (i: IncidentRow) => ({
    id: i.id,
    title: i.title,
    status: i.status,
    impact: i.impact,
    started_at: i.started_at.toISOString(),
    resolved_at: i.resolved_at?.toISOString() ?? null,
    // The automatic opening entry contains the probe error, which stays private.
    updates: (byIncident.get(i.id) ?? []).map((u) => ({
      status: u.status,
      message: u.kind === "opened" && i.source === "auto" ? "We are investigating degraded availability." : u.message,
      created_at: u.created_at.toISOString(),
    })),
  });

  const down = components.filter((c) => c.status === "down").length;
  const overall: Overall =
    open.some((i) => i.impact === "critical") || down > 1
      ? "major_outage"
      : down > 0 || open.length > 0
        ? "partial_outage"
        : components.some((c) => c.status === "maintenance")
          ? "maintenance"
          : "operational";

  const windows = await db.query<{ title: string; description: string | null; starts_at: Date; ends_at: Date }>(sql`
    SELECT title, description, starts_at, ends_at FROM ${T.maintenance_windows}
    WHERE organization_id = ${db.org} AND ends_at > ${now} AND starts_at < ${new Date(now.getTime() + 14 * DAY_MS)}
    ORDER BY starts_at, id LIMIT 10`);

  return {
    name: organization.name,
    title: organization.status_page_title || organization.name,
    overall,
    components,
    active_incidents: open.map(present),
    recent_incidents: recent.map(present),
    maintenance: windows.map((w) => ({
      title: w.title,
      description: w.description,
      starts_at: w.starts_at.toISOString(),
      ends_at: w.ends_at.toISOString(),
      in_progress: w.starts_at <= now,
    })),
    generated_at: now.toISOString(),
  };
}

import "server-only";
import { deliverDueAlerts, enqueueAlerts } from "../alerts/outbox";
import { T } from "../db";
import { HttpError, idParam, invalid, notFound, type ApiResponse, type TenantCtx } from "../http";
import { sql } from "../sql";
import type { TenantDb } from "../tenancy";
import { Input } from "../validate";

const STATES = ["open", "resolved", "all"];
const OPEN_STATUSES = ["investigating", "identified", "monitoring"] as const;
const STATUSES = [...OPEN_STATUSES, "resolved"] as const;
const IMPACTS = ["none", "minor", "major", "critical"] as const;
const PER_PAGE = 50;

type IncidentRow = {
  id: number;
  title: string;
  status: string;
  impact: string;
  source: string;
  is_public: boolean;
  monitor_id: number | null;
  monitor_name: string | null;
  started_at: Date;
  resolved_at: Date | null;
};

function present(i: IncidentRow, now: Date) {
  return {
    id: i.id,
    title: i.title,
    status: i.status,
    impact: i.impact,
    source: i.source,
    is_public: i.is_public,
    monitor: i.monitor_id === null ? null : { id: i.monitor_id, name: i.monitor_name },
    started_at: i.started_at.toISOString(),
    resolved_at: i.resolved_at?.toISOString() ?? null,
    duration_seconds: Math.floor(Math.abs((i.resolved_at ?? now).getTime() - i.started_at.getTime()) / 1000),
  };
}

function select(db: TenantDb) {
  return sql`
    SELECT i.id, i.title, i.status, i.impact, i.source, i.is_public, i.started_at, i.resolved_at,
           m.id AS monitor_id, m.name AS monitor_name
    FROM ${T.incidents} i LEFT JOIN ${T.monitors} m ON m.id = i.monitor_id AND m.organization_id = i.organization_id
    WHERE i.organization_id = ${db.org}`;
}

async function detail(db: TenantDb, id: number, now: Date) {
  const [incident] = await db.query<IncidentRow>(sql`${select(db)} AND i.id = ${id}`);
  if (!incident) throw notFound();
  const updates = await db.query<{ id: number; status: string; kind: string; message: string; created_at: Date }>(sql`
    SELECT id, status, kind, message, created_at FROM ${T.incident_updates}
    WHERE incident_id = ${id} AND organization_id = ${db.org} ORDER BY created_at, id`);
  return { ...present(incident, now), updates: updates.map((u) => ({ ...u, created_at: u.created_at.toISOString() })) };
}

export async function index({ tenant, query, now }: TenantCtx): Promise<ApiResponse> {
  const state = query.get("state") ?? "all";
  if (!STATES.includes(state)) throw invalid({ state: "The selected state is invalid." });
  const given = query.get("page") ?? "";
  const page = /^[1-9]\d{0,8}$/.test(given) ? Number(given) : 1;

  const { db } = tenant;
  const filter = state === "open" ? sql`AND i.resolved_at IS NULL` : state === "resolved" ? sql`AND i.resolved_at IS NOT NULL` : sql``;
  const [{ total }] = await db.query<{ total: number }>(sql`
    SELECT count(*) AS total FROM ${T.incidents} i WHERE i.organization_id = ${db.org} ${filter}`);
  const rows = await db.query<IncidentRow>(sql`
    ${select(db)} ${filter} ORDER BY i.started_at DESC, i.id DESC LIMIT ${PER_PAGE} OFFSET ${(page - 1) * PER_PAGE}`);

  return {
    status: 200,
    body: {
      data: rows.map((row) => present(row, now)),
      meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / PER_PAGE)), total },
    },
  };
}

export async function show(ctx: TenantCtx): Promise<ApiResponse> {
  return { status: 200, body: { data: await detail(ctx.tenant.db, idParam(ctx), ctx.now) } };
}

/** A manual incident, for problems checks cannot see (or to tell customers more). */
export async function store(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const input = new Input(ctx.body);
  const title = input.string("title", { required: true, min: 3, max: 160 });
  const message = input.string("message", { required: true, max: 5000 });
  const status = input.oneOf("status", OPEN_STATUSES) ?? "investigating";
  const impact = input.oneOf("impact", IMPACTS) ?? "minor";
  const isPublic = input.bool("is_public") ?? true;
  const monitorId = input.int("monitor_id", { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }) ?? null;
  input.done();

  const id = await db.tx(async (tx) => {
    if (monitorId !== null) {
      // Only a monitor of this organisation can be linked; the lock keeps it until the insert.
      const found = await tx.query(sql`
        SELECT 1 FROM ${T.monitors} WHERE id = ${monitorId} AND organization_id = ${tx.org} FOR KEY SHARE`);
      if (found.length === 0) throw invalid({ monitor_id: "The selected monitor id is invalid." });
    }
    const [incident] = await tx.query<{ id: number }>(sql`
      INSERT INTO ${T.incidents} (organization_id, monitor_id, title, status, impact, source, is_public, started_at)
      VALUES (${tx.org}, ${monitorId}, ${title}, ${status}, ${impact}, 'manual', ${isPublic}, ${ctx.now})
      RETURNING id`);
    await tx.exec(sql`
      INSERT INTO ${T.incident_updates} (incident_id, organization_id, status, kind, message, created_by, created_at)
      VALUES (${incident.id}, ${tx.org}, ${status}, 'opened', ${message}, ${ctx.user.id}, ${ctx.now})`);
    await enqueueAlerts(tx, incident.id, "opened", ctx.now);
    return incident.id;
  });

  ctx.defer(() => deliverDueAlerts(ctx.services));
  return { status: 201, body: { data: await detail(db, id, ctx.now) } };
}

export async function addUpdate(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const id = idParam(ctx);
  // An unknown incident is a 404 whatever the body says.
  const found = await db.query(sql`SELECT 1 FROM ${T.incidents} WHERE id = ${id} AND organization_id = ${db.org}`);
  if (found.length === 0) throw notFound();

  const input = new Input(ctx.body);
  const status = input.oneOf("status", STATUSES, { required: true });
  const message = input.string("message", { required: true, max: 5000 });
  input.done();
  const resolving = status === "resolved";

  await db.tx(async (tx) => {
    // Locked, so of two updates arriving together the second sees what the first did.
    const [incident] = await tx.query<{ resolved_at: Date | null }>(sql`
      SELECT resolved_at FROM ${T.incidents} WHERE id = ${id} AND organization_id = ${tx.org} FOR UPDATE`);
    if (!incident) throw notFound();
    if (incident.resolved_at !== null) throw new HttpError(422, "This incident is already resolved.");

    await tx.exec(sql`
      UPDATE ${T.incidents} SET status = ${status}, resolved_at = ${resolving ? ctx.now : null}
      WHERE id = ${id} AND organization_id = ${tx.org}`);
    await tx.exec(sql`
      INSERT INTO ${T.incident_updates} (incident_id, organization_id, status, kind, message, created_by, created_at)
      VALUES (${id}, ${tx.org}, ${status}, ${resolving ? "resolved" : "update"}, ${message}, ${ctx.user.id}, ${ctx.now})`);
    if (resolving) await enqueueAlerts(tx, id, "resolved", ctx.now);
  });

  if (resolving) ctx.defer(() => deliverDueAlerts(ctx.services));
  return { status: 200, body: { data: await detail(db, id, ctx.now) } };
}

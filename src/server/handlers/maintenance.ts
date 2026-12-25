import "server-only";
import { T } from "../db";
import { idParam, invalid, noContent, notFound, ok, type ApiResponse, type TenantCtx } from "../http";
import { sql } from "../sql";
import type { TenantDb } from "../tenancy";
import { defined, Input } from "../validate";

const MAX_DAYS = 7;
const DAY = 86_400_000;

type WindowRow = { id: number; title: string; description: string | null; starts_at: Date; ends_at: Date };
type Link = { maintenance_window_id: number; id: number; name: string };

const COLUMNS = sql`id, title, description, starts_at, ends_at`;

async function present(db: TenantDb, windows: WindowRow[], now: Date) {
  const links = await db.query<Link>(sql`
    SELECT l.maintenance_window_id, m.id, m.name
    FROM ${T.maintenance_window_monitors} l JOIN ${T.monitors} m ON m.id = l.monitor_id AND m.organization_id = l.organization_id
    WHERE l.organization_id = ${db.org} AND l.maintenance_window_id = ANY(${windows.map((w) => w.id)}::bigint[])
    ORDER BY m.id`);
  return windows.map((w) => ({
    id: w.id,
    title: w.title,
    description: w.description,
    starts_at: w.starts_at.toISOString(),
    ends_at: w.ends_at.toISOString(),
    state: w.ends_at <= now ? "completed" : w.starts_at <= now ? "in_progress" : "scheduled",
    monitors: links.filter((l) => l.maintenance_window_id === w.id).map((l) => ({ id: l.id, name: l.name })),
  }));
}

/** Reads the fields of a window. With `current`, every field is optional and fills in from it. */
function read(body: Record<string, unknown>, current?: WindowRow) {
  const input = new Input(body);
  const required = current === undefined;
  const title = input.string("title", { required, min: 3, max: 160 });
  const description = input.nullableString("description", { max: 2000 });
  const startsAt = input.date("starts_at", { required });
  const endsAt = input.date("ends_at", { required });
  const monitorIds = input.ids("monitor_ids", { required, min: 1, max: 200 });
  // An explicit null must not be read as "keep the old value".
  for (const name of ["starts_at", "ends_at", "monitor_ids"]) {
    if (input.has(name) && (body[name] === null || body[name] === "")) input.fail(name, `The ${name.replaceAll("_", " ")} field is required.`);
  }
  input.done();

  const starts = startsAt ?? current!.starts_at;
  const ends = endsAt ?? current!.ends_at;
  if (ends <= starts) throw invalid({ ends_at: "The window must end after it starts." });
  if (ends.getTime() - starts.getTime() > MAX_DAYS * DAY) {
    throw invalid({ ends_at: `A maintenance window can last at most ${MAX_DAYS} days.` });
  }
  return { fields: defined({ title, description }), starts, ends, monitorIds };
}

/** Replaces the window's monitors. Every id must belong to this organisation. */
async function link(db: TenantDb, windowId: number, monitorIds: number[]): Promise<void> {
  const owned = await db.query<{ id: number }>(sql`
    SELECT id FROM ${T.monitors} WHERE organization_id = ${db.org} AND id = ANY(${monitorIds}::bigint[]) ORDER BY id FOR KEY SHARE`);
  const known = new Set(owned.map((m) => m.id));
  const errors = monitorIds.flatMap((id, i) => (known.has(id) ? [] : [[`monitor_ids.${i}`, `The selected monitor_ids.${i} is invalid.`]]));
  if (errors.length > 0) throw invalid(Object.fromEntries(errors));

  await db.exec(sql`
    DELETE FROM ${T.maintenance_window_monitors} WHERE maintenance_window_id = ${windowId} AND organization_id = ${db.org}`);
  await db.exec(sql`
    INSERT INTO ${T.maintenance_window_monitors} (maintenance_window_id, monitor_id, organization_id)
    SELECT ${windowId}::bigint, id, ${db.org}::bigint FROM ${T.monitors}
    WHERE organization_id = ${db.org} AND id = ANY(${monitorIds}::bigint[])`);
}

export async function index({ tenant, now }: TenantCtx): Promise<ApiResponse> {
  const { db } = tenant;
  const windows = await db.query<WindowRow>(sql`
    SELECT ${COLUMNS} FROM ${T.maintenance_windows}
    WHERE organization_id = ${db.org} AND ends_at > ${new Date(now.getTime() - 30 * DAY)}
    ORDER BY starts_at DESC, id DESC`);
  return ok(await present(db, windows, now));
}

export async function store({ tenant, body, now }: TenantCtx): Promise<ApiResponse> {
  const { fields, starts, ends, monitorIds } = read(body);

  const data = await tenant.db.tx(async (db) => {
    const [window] = await db.query<WindowRow>(sql`
      INSERT INTO ${T.maintenance_windows} (organization_id, title, description, starts_at, ends_at)
      VALUES (${db.org}, ${fields.title}, ${fields.description ?? null}, ${starts}, ${ends})
      RETURNING ${COLUMNS}`);
    await link(db, window.id, monitorIds!);
    return (await present(db, [window], now))[0];
  });
  return ok(data, 201);
}

export async function update(ctx: TenantCtx): Promise<ApiResponse> {
  const id = idParam(ctx);
  const data = await ctx.tenant.db.tx(async (db) => {
    // Locked, so two partial updates cannot each validate against dates the other replaces.
    const [current] = await db.query<WindowRow>(sql`
      SELECT ${COLUMNS} FROM ${T.maintenance_windows} WHERE id = ${id} AND organization_id = ${db.org} FOR UPDATE`);
    if (!current) throw notFound();

    const { fields, starts, ends, monitorIds } = read(ctx.body, current);
    const [window] = await db.query<WindowRow>(sql`
      UPDATE ${T.maintenance_windows} SET
        title = ${fields.title ?? current.title},
        description = ${fields.description === undefined ? current.description : fields.description},
        starts_at = ${starts}, ends_at = ${ends}
      WHERE id = ${id} AND organization_id = ${db.org}
      RETURNING ${COLUMNS}`);
    if (monitorIds) await link(db, id, monitorIds);
    return (await present(db, [window], ctx.now))[0];
  });
  return ok(data);
}

export async function destroy(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const deleted = await db.exec(sql`DELETE FROM ${T.maintenance_windows} WHERE id = ${idParam(ctx)} AND organization_id = ${db.org}`);
  if (deleted === 0) throw notFound();
  return noContent();
}

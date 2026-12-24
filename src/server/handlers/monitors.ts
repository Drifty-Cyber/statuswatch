import "server-only";
import { config } from "../config";
import { T } from "../db";
import { HttpError, idParam, invalid, noContent, notFound, ok, type ApiResponse, type TenantCtx } from "../http";
import { checkMonitorNow } from "../monitoring/runner";
import { jitterFor } from "../monitoring/slots";
import { series, uptimeSince, type Range } from "../monitoring/stats";
import { BlockedTarget, type TargetGuard } from "../net/target-guard";
import { join, raw, sql } from "../sql";
import type { TenantDb } from "../tenancy";
import { defined, Input } from "../validate";

const DAY_MS = 86_400_000;
const TYPES = ["http", "keyword", "tcp"] as const;
const METHODS = ["GET", "HEAD"] as const;
const KEYWORD_MODES = ["present", "absent"] as const;
const RANGES: readonly Range[] = ["24h", "7d", "30d"];

/** The only columns a request can change. */
const COLUMNS = [
  "name", "type", "url", "host", "port", "method", "keyword", "keyword_mode", "expected_status_min", "expected_status_max",
  "interval_seconds", "timeout_seconds", "failure_threshold", "recovery_threshold", "is_public",
] as const;

type Settings = {
  name: string;
  type: (typeof TYPES)[number];
  url: string | null;
  host: string | null;
  port: number | null;
  method: (typeof METHODS)[number];
  keyword: string | null;
  keyword_mode: (typeof KEYWORD_MODES)[number] | null;
  expected_status_min: number;
  expected_status_max: number;
  interval_seconds: number;
  timeout_seconds: number;
  failure_threshold: number;
  recovery_threshold: number;
  is_public: boolean;
};

type Row = Settings & {
  id: number;
  status: "pending" | "up" | "down";
  is_paused: boolean;
  is_flapping: boolean;
  last_checked_at: Date | null;
  last_response_ms: number | null;
  last_error: string | null;
  next_check_at: Date | null;
};

const DEFAULTS = {
  url: null,
  host: null,
  port: null,
  method: "GET",
  keyword: null,
  keyword_mode: null,
  expected_status_min: 200,
  expected_status_max: 299,
  interval_seconds: 60,
  timeout_seconds: 10,
  failure_threshold: 2,
  recovery_threshold: 2,
  is_public: true,
} as const;

function present(m: Row) {
  return {
    id: m.id,
    name: m.name,
    type: m.type,
    url: m.url,
    host: m.host,
    port: m.port,
    method: m.method,
    keyword: m.keyword,
    keyword_mode: m.keyword_mode,
    expected_status_min: m.expected_status_min,
    expected_status_max: m.expected_status_max,
    interval_seconds: m.interval_seconds,
    timeout_seconds: m.timeout_seconds,
    failure_threshold: m.failure_threshold,
    recovery_threshold: m.recovery_threshold,
    status: m.is_paused ? "paused" : m.status,
    is_paused: m.is_paused,
    is_public: m.is_public,
    is_flapping: m.is_flapping,
    last_checked_at: m.last_checked_at?.toISOString() ?? null,
    last_response_ms: m.last_response_ms,
    last_error: m.last_error,
    next_check_at: m.next_check_at?.toISOString() ?? null,
  };
}

async function find(db: TenantDb, id: number, lock = false): Promise<Row> {
  const [row] = await db.query<Row>(
    sql`SELECT * FROM ${T.monitors} WHERE id = ${id} AND organization_id = ${db.org} ${lock ? raw("FOR UPDATE") : raw("")}`,
  );
  if (!row) throw notFound();
  return row;
}

/** Validates a create (existing is null) or a partial update, then applies the SSRF guard. */
async function validated(body: Record<string, unknown>, existing: Row | null, guard: TargetGuard): Promise<Partial<Settings>> {
  const input = new Input(body);
  const partial = existing !== null;
  const type = input.has("type") ? body.type : existing?.type;
  const tcp = type === "tcp";

  // A field that is sent must hold a value: null or "" is not the same as leaving it out.
  const optional = ["type", "interval_seconds", "timeout_seconds", "failure_threshold", "recovery_threshold"];
  if (!tcp) optional.push("method", "expected_status_min", "expected_status_max");
  if (type === "keyword") optional.push("keyword_mode");
  for (const field of optional) {
    if (input.has(field) && (body[field] === null || body[field] === "")) input.fail(field, `The ${field.replaceAll("_", " ")} field is required.`);
  }

  const statusMin = tcp ? undefined : input.int("expected_status_min", { min: 100, max: 599 });
  const statusMax = tcp ? undefined : input.int("expected_status_max", { min: 100, max: 599 });
  const data = {
    name: input.string("name", { required: !partial, max: 120 }),
    type: input.oneOf("type", TYPES, { required: !partial }),
    interval_seconds: input.int("interval_seconds", { min: 1, max: 86_400 }),
    timeout_seconds: input.int("timeout_seconds", { min: 1, max: 25 }),
    failure_threshold: input.int("failure_threshold", { min: 1, max: 10 }),
    recovery_threshold: input.int("recovery_threshold", { min: 1, max: 10 }),
    is_public: input.bool("is_public"),
    ...(tcp
      ? {
          host: input.string("host", { required: existing?.type !== "tcp", max: 253 }),
          port: input.int("port", { required: existing?.type !== "tcp", min: 1, max: 65535 }),
        }
      : {
          url: input.string("url", { required: !partial || existing.type === "tcp", max: 2048 }),
          method: input.oneOf("method", METHODS),
          expected_status_min: statusMin,
          expected_status_max: statusMax,
        }),
    ...(type === "keyword"
      ? {
          keyword: input.string("keyword", { required: existing?.type !== "keyword", max: 200 }),
          keyword_mode: input.oneOf("keyword_mode", KEYWORD_MODES),
        }
      : {}),
  };

  if (data.interval_seconds !== undefined && !config().allowedIntervals.includes(data.interval_seconds)) {
    input.fail("interval_seconds", "The selected interval seconds is invalid.");
  }
  if (statusMin !== undefined || statusMax !== undefined) {
    const min = statusMin ?? existing?.expected_status_min ?? DEFAULTS.expected_status_min;
    const max = statusMax ?? existing?.expected_status_max ?? DEFAULTS.expected_status_max;
    if (max < min) input.fail("expected_status_max", `The expected status max field must be greater than or equal to ${min}.`);
  }
  input.done();

  const values: Partial<Settings> = defined(data);
  const interval = values.interval_seconds ?? existing?.interval_seconds ?? DEFAULTS.interval_seconds;
  const timeout = values.timeout_seconds ?? existing?.timeout_seconds ?? DEFAULTS.timeout_seconds;
  if (timeout >= interval) throw invalid({ timeout_seconds: "The timeout must be shorter than the interval." });

  // SSRF guard at save time; the runner checks again before every request (ADR 0005).
  try {
    if (tcp) {
      await guard.vetHostPort(String(values.host ?? existing?.host), Number(values.port ?? existing?.port));
      Object.assign(values, { url: null, keyword: null, keyword_mode: null });
    } else {
      await guard.vetUrl(String(values.url ?? existing?.url));
      Object.assign(values, { host: null, port: null });
    }
  } catch (error) {
    if (error instanceof BlockedTarget) throw invalid({ [tcp ? "host" : "url"]: error.message });
    throw error;
  }

  if (type === "keyword") values.keyword_mode ??= existing?.keyword_mode ?? "present";
  else if (type === "http") Object.assign(values, { keyword: null, keyword_mode: null });

  return values;
}

function checkSoon(ctx: TenantCtx, id: number): void {
  ctx.defer(() => checkMonitorNow(ctx.services, id));
}

export async function index({ tenant, now }: TenantCtx): Promise<ApiResponse> {
  const { db } = tenant;
  const monitors = await db.query<Row>(sql`SELECT * FROM ${T.monitors} WHERE organization_id = ${db.org} ORDER BY name, id`);
  const uptime = await uptimeSince(db, monitors.map((m) => m.id), new Date(now.getTime() - DAY_MS), now);
  return ok(monitors.map((m) => ({ ...present(m), uptime_24h: uptime.get(m.id)?.uptime ?? null, avg_ms_24h: uptime.get(m.id)?.avg_ms ?? null })));
}

export async function show(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const monitor = await find(db, idParam(ctx));
  const since = async (days: number) =>
    (await uptimeSince(db, [monitor.id], new Date(ctx.now.getTime() - days * DAY_MS), ctx.now)).get(monitor.id)?.uptime ?? null;
  return ok({ ...present(monitor), uptime: { "24h": await since(1), "7d": await since(7), "30d": await since(30) } });
}

export async function store(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const assertRoom = async (scope: TenantDb) => {
    const [{ total }] = await scope.query<{ total: number }>(sql`SELECT count(*) AS total FROM ${T.monitors} WHERE organization_id = ${scope.org}`);
    if (total >= config().maxMonitorsPerOrg) throw new HttpError(422, "Monitor limit reached for this organisation.");
  };

  // Early answer without any DNS lookup; the check that counts is the locked one below.
  await assertRoom(db);
  const data = await validated(ctx.body, null, ctx.services.guard);
  const values = { ...DEFAULTS, ...data };

  const monitor = await db.tx(async (tx) => {
    // Serialises creation per organisation, so parallel requests cannot pass the limit together.
    await tx.query(sql`SELECT 1 FROM ${T.organizations} WHERE id = ${tx.org} FOR UPDATE`);
    await assertRoom(tx);

    const [{ id }] = await tx.query<{ id: number }>(sql`
      INSERT INTO ${T.monitors} (organization_id, next_check_at, ${join(COLUMNS.map((c) => raw(c)))})
      VALUES (${tx.org}, ${ctx.now}, ${join(COLUMNS.map((c) => sql`${values[c]}`))})
      RETURNING id`);
    // The offset is derived from the id, so it can only be set once the row exists.
    const [row] = await tx.query<Row>(sql`
      UPDATE ${T.monitors} SET jitter_offset_ms = ${jitterFor(id, values.interval_seconds)}
      WHERE id = ${id} AND organization_id = ${tx.org} RETURNING *`);
    return row;
  });

  checkSoon(ctx, monitor.id);
  return ok(present(monitor), 201);
}

export async function update(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const id = idParam(ctx);

  // Validation needs DNS, so it runs outside the transaction and is redone if the settings moved meanwhile.
  for (let attempt = 0; attempt < 3; attempt++) {
    const seen = await find(db, id);
    const data = await validated(ctx.body, seen, ctx.services.guard);

    const result = await db.tx(async (tx) => {
      const current = await find(tx, id, true);
      if (COLUMNS.some((c) => current[c] !== seen[c])) return null;

      const changed = COLUMNS.filter((c) => data[c] !== undefined && data[c] !== current[c]);
      if (changed.length === 0) return { monitor: current, retargeted: false };

      const sets = changed.map((c) => sql`${raw(c)} = ${data[c]}`);
      if (changed.includes("interval_seconds")) sets.push(sql`jitter_offset_ms = ${jitterFor(id, data.interval_seconds!)}`);
      const retargeted = changed.some((c) => c === "type" || c === "url" || c === "host" || c === "port");
      if (retargeted) sets.push(sql`next_check_at = ${ctx.now}`);

      const [monitor] = await tx.query<Row>(sql`
        UPDATE ${T.monitors} SET ${join(sets)} WHERE id = ${id} AND organization_id = ${tx.org} RETURNING *`);
      return { monitor, retargeted };
    });

    if (result) {
      if (result.retargeted && !result.monitor.is_paused) checkSoon(ctx, id);
      return ok(present(result.monitor));
    }
  }
  throw new HttpError(409, "The monitor was changed at the same time. Try again.");
}

export async function destroy(ctx: TenantCtx): Promise<ApiResponse> {
  const id = idParam(ctx);
  await ctx.tenant.db.tx(async (db) => {
    const monitor = await find(db, id, true);
    // Automatic incidents name their monitor and outlive it, so a private one's stay private.
    if (!monitor.is_public) {
      await db.exec(sql`UPDATE ${T.incidents} SET is_public = false WHERE monitor_id = ${id} AND organization_id = ${db.org} AND source = 'auto'`);
    }
    await db.exec(sql`DELETE FROM ${T.monitors} WHERE id = ${id} AND organization_id = ${db.org}`);
  });
  return noContent();
}

export async function results(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const monitor = await find(db, idParam(ctx));
  const range = (ctx.query.get("range") ?? "24h") as Range;
  if (!RANGES.includes(range)) throw invalid({ range: "The selected range is invalid." });
  return ok(await series(db, monitor.id, range, ctx.now));
}

export async function pause(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const [monitor] = await db.query<Row>(sql`
    UPDATE ${T.monitors} SET is_paused = true, claimed_until = NULL, confirm_due_at = NULL, confirm_claimed_until = NULL
    WHERE id = ${idParam(ctx)} AND organization_id = ${db.org} RETURNING *`);
  if (!monitor) throw notFound();
  return ok(present(monitor));
}

export async function resume(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const [monitor] = await db.query<Row>(sql`
    UPDATE ${T.monitors} SET is_paused = false, next_check_at = ${ctx.now}
    WHERE id = ${idParam(ctx)} AND organization_id = ${db.org} RETURNING *`);
  if (!monitor) throw notFound();
  checkSoon(ctx, monitor.id);
  return ok(present(monitor));
}

export async function checkNow(ctx: TenantCtx): Promise<ApiResponse> {
  const monitor = await find(ctx.tenant.db, idParam(ctx));
  if (monitor.is_paused) throw new HttpError(422, "Resume the monitor before running a check.");
  checkSoon(ctx, monitor.id);
  return { status: 202, body: { message: "Check queued." } };
}

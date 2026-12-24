import "server-only";
import { config } from "../config";
import { T, type Db } from "../db";
import { raw, sql, type Sql } from "../sql";

/** `lease` identifies the claim: only its holder may run the check and record the result. */
export type Claim = { id: number; scheduled_for: Date; lease: Date };
export type Lease = Omit<Claim, "scheduled_for">;

const ms = (date: Date) => sql`to_timestamp(${date.getTime()}::bigint / 1000.0)`;

/** First grid slot strictly after a time, in SQL (see slots.ts). The floor also slows monitors saved before it was raised. */
function slotAfter(at: Date) {
  const interval = sql`(GREATEST(m.interval_seconds, ${config().minIntervalSeconds}::integer)::bigint * 1000)`;
  return sql`to_timestamp((((${at.getTime()}::bigint - m.jitter_offset_ms) / ${interval} + 1) * ${interval} + m.jitter_offset_ms) / 1000.0)`;
}

const lease = (now: Date) => sql`${ms(now)} + make_interval(secs => m.timeout_seconds + ${config().checks.claimGraceSeconds}::integer)`;

/**
 * Picks up to `limit` free rows, taking turns between organisations: the one with the fewest checks
 * running goes first, and none gets more than `perOrg` at once. Slow targets of one organisation can
 * therefore never hold up everybody else's checks.
 *
 * Always used as a MATERIALIZED CTE. As a plain subquery the planner may run it again for every row
 * it joins, and with SKIP LOCKED each run finds different rows, so LIMIT would mean nothing.
 */
function pick(o: { due: (alias: Sql) => Sql; order: "next_check_at" | "confirm_due_at"; claim: "claimed_until" | "confirm_claimed_until"; perOrg: number; limit: number; now: Date }): Sql {
  const order = raw(o.order);
  const claim = raw(o.claim);
  const free = (alias: Sql) => sql`${alias}.is_paused = false AND (${alias}.${claim} IS NULL OR ${alias}.${claim} < ${ms(o.now)}) AND ${o.due(alias)}`;
  return sql`
    SELECT d.id, d.next_check_at FROM ${T.monitors} d
    JOIN (
      SELECT w.id, row_number() OVER (PARTITION BY w.organization_id ORDER BY w.${order}, w.id) + COALESCE(busy.n, 0) AS turn
      FROM ${T.monitors} w
      LEFT JOIN (SELECT organization_id, count(*) AS n FROM ${T.monitors} WHERE ${claim} >= ${ms(o.now)} GROUP BY organization_id) busy
        ON busy.organization_id = w.organization_id
      WHERE ${free(raw("w"))}
    ) q ON q.id = d.id
    WHERE q.turn <= ${o.perOrg} AND ${free(raw("d"))}
    ORDER BY q.turn, d.${order}, d.id LIMIT ${o.limit}
    FOR UPDATE OF d SKIP LOCKED`;
}

/**
 * Claims monitors due at `dueAt` (ADR 0004). One statement both selects and claims, with FOR UPDATE
 * SKIP LOCKED, so two function instances running at once can never claim the same monitor.
 * claimed_until stops a slow check from being started again while it is still running, and expires
 * if the function dies.
 */
export function claimDue(db: Db, dueAt: Date, now: Date, limit: number): Promise<Claim[]> {
  const due = (alias: Sql) => sql`${alias}.next_check_at <= ${ms(dueAt)}`;
  return db.query<Claim>(sql`
    WITH due AS MATERIALIZED (${pick({ due, order: "next_check_at", claim: "claimed_until", perOrg: config().checks.maxPerOrg, limit, now })})
    UPDATE ${T.monitors} AS m
    SET next_check_at = ${slotAfter(dueAt)}, claimed_until = ${lease(now)}
    FROM due
    WHERE m.id = due.id
    RETURNING m.id, due.next_check_at AS scheduled_for, m.claimed_until AS lease`);
}

/** Claims one monitor right now ("check now", a new monitor). Null while a check is already running. */
export async function claimOne(db: Db, id: number, now: Date): Promise<Lease | null> {
  const [claimed] = await db.query<Lease>(sql`
    UPDATE ${T.monitors} AS m
    SET next_check_at = CASE WHEN m.next_check_at <= ${ms(now)} THEN ${slotAfter(now)} ELSE m.next_check_at END, claimed_until = ${lease(now)}
    WHERE m.id = ${id} AND m.is_paused = false AND (m.claimed_until IS NULL OR m.claimed_until < ${ms(now)})
    RETURNING m.id, m.claimed_until AS lease`);
  return claimed ?? null;
}

/** Claims owed confirmation checks left behind by a function that died or ran out of time. */
export function claimConfirmations(db: Db, now: Date, limit: number): Promise<Lease[]> {
  const due = (alias: Sql) => sql`${alias}.confirm_due_at IS NOT NULL`;
  return db.query<Lease>(sql`
    WITH due AS MATERIALIZED (${pick({ due, order: "confirm_due_at", claim: "confirm_claimed_until", perOrg: Math.ceil(config().checks.maxPerOrg / 2), limit, now })})
    UPDATE ${T.monitors} AS m SET confirm_claimed_until = ${lease(now)}
    FROM due
    WHERE m.id = due.id
    RETURNING m.id, m.confirm_claimed_until AS lease`);
}

/** Claims the confirmation one monitor owes, right after the check that asked for it. */
export async function claimConfirmation(db: Db, id: number, now: Date): Promise<Lease | null> {
  const [claimed] = await db.query<Lease>(sql`
    UPDATE ${T.monitors} AS m SET confirm_claimed_until = ${lease(now)}
    WHERE m.id = ${id} AND m.is_paused = false AND m.confirm_due_at IS NOT NULL
      AND (m.confirm_claimed_until IS NULL OR m.confirm_claimed_until < ${ms(now)})
    RETURNING m.id, m.confirm_claimed_until AS lease`);
  return claimed ?? null;
}

/**
 * Whether any check is due and free, or any confirmation owed. After an empty claim this tells
 * "nothing left" from "left, but its organisation is already running its full share".
 */
export async function anyUnclaimed(db: Db, dueAt: Date, now: Date): Promise<boolean> {
  const rows = await db.query(sql`
    SELECT 1 FROM ${T.monitors} WHERE is_paused = false AND (
      (next_check_at <= ${ms(dueAt)} AND (claimed_until IS NULL OR claimed_until < ${ms(now)}))
      OR (confirm_due_at IS NOT NULL AND (confirm_claimed_until IS NULL OR confirm_claimed_until < ${ms(now)}))
    ) LIMIT 1`);
  return rows.length > 0;
}

/** Checks running now across every instance; the tick claims nothing while there are too many. */
export async function inFlight(db: Db, now: Date): Promise<number> {
  const [row] = await db.query<{ n: number }>(sql`SELECT count(*) AS n FROM ${T.monitors} WHERE claimed_until > ${ms(now)}`);
  return row.n;
}

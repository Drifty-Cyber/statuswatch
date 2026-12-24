import { beforeEach, describe, expect, it } from "vitest";
import { config, overrideConfig } from "@/server/config";
import { T } from "@/server/db";
import { pruneHistory, runRollups } from "@/server/monitoring/rollups";
import { uptimeSince, series } from "@/server/monitoring/stats";
import { sql } from "@/server/sql";
import { TenantDb } from "@/server/tenancy";
import { count, createMonitor, createOrg, createUser, db, orgWithMember, useDatabase } from "./helpers";

useDatabase();

const now = new Date("2026-03-10T14:20:00Z");
const at = (time: string) => new Date(`2026-03-10T${time}:00Z`);
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
let orgId: number;
let monitorId: number;

beforeEach(async () => {
  orgId = (await orgWithMember()).org.id;
  monitorId = (await createMonitor(orgId)).id;
});

async function result(checkedAt: Date, ok: boolean, ms = 100, confirmation = false): Promise<void> {
  await db.exec(sql`INSERT INTO ${T.check_results} (monitor_id, organization_id, checked_at, ok, response_time_ms, is_confirmation)
    VALUES (${monitorId}, ${orgId}, ${checkedAt}, ${ok}, ${ms}, ${confirmation})`);
}

async function rollup(period: string, start: string) {
  const [row] = await db.query<{ checks: number; failures: number; avg_ms: number; max_ms: number; total_ms: number }>(
    sql`SELECT * FROM ${T.check_rollups} WHERE period = ${period} AND bucket_start = ${new Date(start)}`,
  );
  return row;
}

async function insertRollup(period: string, start: Date, checks = 1, failures = 0): Promise<void> {
  await db.exec(sql`INSERT INTO ${T.check_rollups} (monitor_id, organization_id, period, bucket_start, checks, failures, total_ms, avg_ms, max_ms)
    VALUES (${monitorId}, ${orgId}, ${period}, ${start}, ${checks}, ${failures}, ${checks * 10}, 10, 10)`);
}

describe("rollups", () => {
  it("rolls complete hours into hourly buckets, excluding confirmations", async () => {
    await result(at("13:05"), true, 100);
    await result(at("13:35"), true, 300);
    await result(at("13:50"), false, 900);
    await result(at("13:51"), false, 900, true);
    await result(at("14:10"), true, 50);
    await runRollups(db, now);
    expect(await rollup("hour", "2026-03-10T13:00:00Z")).toMatchObject({ checks: 3, failures: 1, avg_ms: 433, max_ms: 900, total_ms: 1300 });
    expect(await rollup("hour", "2026-03-10T14:00:00Z")).toBeUndefined();
  });

  it("rolls hours into days", async () => {
    await result(at("11:00"), true);
    await result(at("12:00"), false);
    await result(at("13:00"), true);
    await runRollups(db, now);
    expect(await rollup("day", "2026-03-10T00:00:00Z")).toMatchObject({ checks: 3, failures: 1 });
  });

  it("is idempotent and absorbs late results", async () => {
    await result(at("13:00"), true);
    await runRollups(db, now);
    await runRollups(db, now);
    expect((await rollup("hour", "2026-03-10T13:00:00Z")).checks).toBe(1);
    await result(at("13:59"), false);
    await runRollups(db, new Date(now.getTime() + 1_800_000));
    expect((await rollup("hour", "2026-03-10T13:00:00Z")).checks).toBe(2);
    expect(await count("check_rollups", sql`period = 'hour'`)).toBe(1);
  });

  it("does nothing while another run holds the lock", async () => {
    await result(at("13:00"), true);
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const until = new Promise<void>((r) => (release = r));
    const other = db.tx(async (tx) => {
      await tx.query(sql`SELECT pg_advisory_xact_lock(hashtext(${`${config().schema}:rollups`}))`);
      held();
      await until;
    });
    await holding;
    expect(await runRollups(db, now)).toEqual({ hourly: 0, daily: 0 });
    release();
    await other;
    expect((await runRollups(db, now)).hourly).toBe(1);
  });
});

describe("retention", () => {
  it("prunes each tier past its retention, in batches", async () => {
    overrideConfig({ retention: { batchSize: 2 } });
    for (let i = 1; i <= 5; i++) await result(new Date(daysAgo(8).getTime() + i * 60_000), true);
    await result(daysAgo(6), true);
    await insertRollup("hour", daysAgo(91));
    await insertRollup("hour", daysAgo(89));
    await insertRollup("day", daysAgo(401));
    await insertRollup("day", daysAgo(200));
    for (const days of [31, 29]) {
      await db.exec(sql`INSERT INTO ${T.state_changes} (monitor_id, organization_id, from_status, to_status, changed_at)
        VALUES (${monitorId}, ${orgId}, 'up', 'down', ${daysAgo(days)})`);
    }

    expect(await pruneHistory(db, now)).toEqual({ raw: 5, hourly: 1, daily: 1, state_changes: 1 });
    expect(await count("check_results")).toBe(1);
    expect(await count("check_rollups")).toBe(2);
    expect(await count("state_changes")).toBe(1);
  });

  it("removes expired tokens, long-expired invitations and stale limits only", async () => {
    await db.exec(sql`DELETE FROM ${T.api_tokens}`);
    const user = await createUser();
    await db.exec(sql`UPDATE ${T.api_tokens} SET expires_at = ${daysAgo(1)} WHERE user_id = ${user.id}`);
    const fresh = await createUser();
    await db.exec(sql`UPDATE ${T.api_tokens} SET expires_at = ${daysAgo(-1)} WHERE user_id = ${fresh.id}`);
    for (const [i, days] of [31, 29, -1].entries()) {
      await db.exec(sql`INSERT INTO ${T.invitations} (organization_id, email, role, token_hash, expires_at)
        VALUES (${orgId}, 'a@example.com', 'member', ${String(i).repeat(64)}, ${daysAgo(days)})`);
    }
    await db.exec(sql`INSERT INTO ${T.rate_limits} (key, hits, expires_at) VALUES (${"a".repeat(64)}, 1, ${daysAgo(1)}), (${"b".repeat(64)}, 1, ${daysAgo(-1)})`);

    await pruneHistory(db, now);
    expect(await count("api_tokens")).toBe(1);
    expect(await count("invitations")).toBe(2);
    expect(await count("rate_limits")).toBe(1);
  });
});

describe("stats over rollups", () => {
  it("combines hourly rollups with the raw tail for long windows, without double counting", async () => {
    await insertRollup("hour", daysAgo(20), 10, 1);
    await insertRollup("hour", daysAgo(3), 100, 100); // inside the raw window: ignored
    await result(daysAgo(1), false, 10);
    await result(daysAgo(1), true, 10);
    const stats = await uptimeSince(new TenantDb(db, orgId), [monitorId], daysAgo(30), now);
    expect(stats.get(monitorId)).toEqual({ checks: 12, uptime: 83.333, avg_ms: 10 });
  });

  it("has nothing for another organisation's ids", async () => {
    await result(daysAgo(0), true);
    await insertRollup("hour", daysAgo(2));
    const other = new TenantDb(db, (await createOrg()).id);
    expect((await uptimeSince(other, [monitorId], daysAgo(1), now)).size).toBe(0);
    expect((await uptimeSince(other, [monitorId], daysAgo(30), now)).size).toBe(0);
    expect(await series(other, monitorId, "7d", now)).toEqual([]);
    expect(await series(new TenantDb(db, orgId), monitorId, "7d", now)).toHaveLength(1);
  });
});

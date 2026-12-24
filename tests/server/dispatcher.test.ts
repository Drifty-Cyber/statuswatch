import { describe, expect, it } from "vitest";
import { overrideConfig } from "@/server/config";
import { PoolDb, T } from "@/server/db";
import { claimConfirmations, claimDue, claimOne } from "@/server/monitoring/dispatcher";
import { checkMonitorNow, tick } from "@/server/monitoring/runner";
import { jitterFor, nextSlot, tickTime } from "@/server/monitoring/slots";
import { sql } from "@/server/sql";
import type { ProbeResult } from "@/server/net/prober";
import { Pool } from "pg";
import { TEST_DATABASE_URL } from "../env";
import { count, createMonitor, createOrg, db, down, freezeTime, getMonitor, services, up, useDatabase } from "./helpers";

const NOW = new Date("2026-03-01T12:00:07Z");
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

describe("slots", () => {
  it("returns the next grid point strictly after now", () => {
    const now = new Date("2026-01-01T00:00:10Z");
    expect(nextSlot(30, 0, now).toISOString()).toBe("2026-01-01T00:00:30.000Z");
    expect(nextSlot(30, 5000, now).toISOString()).toBe("2026-01-01T00:00:35.000Z");
    expect(nextSlot(60, 0, new Date("2026-01-01T00:01:00Z")).toISOString()).toBe("2026-01-01T00:02:00.000Z");
  });

  it("does not drift however long checks take", () => {
    let slot = nextSlot(30, 12_345, new Date("2026-01-01T00:00:00Z"));
    for (let i = 0; i < 200; i++) {
      const next = nextSlot(30, 12_345, new Date(slot.getTime() + 1 + ((i * 7919) % 29_000)));
      expect(next.getTime() - slot.getTime()).toBe(30_000);
      slot = next;
    }
  });

  it("skips missed slots after downtime", () => {
    expect(nextSlot(60, 0, new Date("2026-01-01T00:17:04Z")).toISOString()).toBe("2026-01-01T00:18:00.000Z");
  });

  it("spreads monitors evenly with stable jitter", () => {
    const buckets = Array<number>(10).fill(0);
    for (let id = 1; id <= 5000; id++) {
      const jitter = jitterFor(id, 60);
      expect(jitter).toBeGreaterThanOrEqual(0);
      expect(jitter).toBeLessThan(60_000);
      buckets[Math.floor(jitter / 6000)]++;
    }
    for (const n of buckets) {
      expect(n).toBeGreaterThan(400);
      expect(n).toBeLessThan(600);
    }
    expect(jitterFor(42, 60)).toBe(jitterFor(42, 60));
  });

  it("maps a late or slightly early wake-up to the same tick", () => {
    for (const t of ["11:59:57.000", "12:00:00.000", "12:00:03.200", "12:00:54.900"]) {
      expect(tickTime(new Date(`2026-03-01T${t}Z`), 60).toISOString()).toBe("2026-03-01T12:00:00.000Z");
    }
  });

  it("gives every monitor exactly one check per tick, whatever the wake-up delay", () => {
    const delays = [0, 3200, 40, 9000, 1, 700, 50_000, 0];
    for (const jitter of [0, 1, 30, 29_999, 59_970, 59_999]) {
      let next = nextSlot(60, jitter, new Date("2026-03-01T11:59:00Z"));
      delays.forEach((delay, i) => {
        const tickAt = tickTime(new Date(Date.UTC(2026, 2, 1, 12, i) + delay), 60);
        expect(next.getTime()).toBeLessThanOrEqual(tickAt.getTime());
        next = nextSlot(60, jitter, tickAt);
        expect(next.getTime()).toBeGreaterThan(tickAt.getTime());
      });
    }
  });
});

describe("claims", () => {
  useDatabase();

  const due = async (attrs: Record<string, unknown> = {}) => {
    const org = await createOrg();
    return createMonitor(org.id, { next_check_at: at(-1), ...attrs });
  };
  const ids = (rows: { id: number }[]) => rows.map((r) => r.id).sort((a, b) => a - b);

  it("claims only due, active, unclaimed monitors", async () => {
    const wanted = await due();
    await due({ next_check_at: at(60) });
    await due({ is_paused: true });
    await due({ claimed_until: at(20) });
    expect(ids(await claimDue(db, NOW, NOW, 100))).toEqual([wanted.id]);
  });

  it("never claims a monitor twice while its check is in flight, even once due again", async () => {
    const m = await due();
    expect(await claimDue(db, NOW, NOW, 100)).toHaveLength(1);
    expect(await claimDue(db, NOW, NOW, 100)).toHaveLength(0);
    await db.exec(sql`UPDATE ${T.monitors} SET next_check_at = ${NOW} WHERE id = ${m.id}`);
    expect(await claimDue(db, at(5), at(5), 100)).toHaveLength(0);
    expect(await claimOne(db, m.id, at(5))).toBeNull();
  });

  it("frees a crashed claim after timeout plus grace", async () => {
    const m = await due({ timeout_seconds: 10 });
    await claimDue(db, NOW, NOW, 100);
    await db.exec(sql`UPDATE ${T.monitors} SET next_check_at = ${NOW} WHERE id = ${m.id}`);
    expect(await claimDue(db, at(24), at(24), 100)).toHaveLength(0);
    expect(ids(await claimDue(db, at(26), at(26), 100))).toEqual([m.id]);
  });

  it("moves next_check_at to the same grid slot the TypeScript arithmetic gives", async () => {
    overrideConfig({ minIntervalSeconds: 30 });
    for (const [interval, jitter] of [[30, 0], [30, 12_345], [60, 1], [60, 59_999], [60, 7_000], [60, 7_001]]) {
      const m = await due({ interval_seconds: interval, jitter_offset_ms: jitter });
      await claimDue(db, NOW, NOW, 100);
      expect((await getMonitor(m.id)).next_check_at).toEqual(nextSlot(interval, jitter, NOW));
    }
  });

  it("schedules monitors saved with a faster interval at the deployment floor", async () => {
    const now = new Date("2026-03-01T12:00:00.001Z");
    const m = await due({ interval_seconds: 30, next_check_at: new Date(now.getTime() - 1000) });
    await claimDue(db, now, now, 100);
    expect((await getMonitor(m.id)).next_check_at.toISOString()).toBe("2026-03-01T12:01:00.000Z");
  });

  it("snaps forward after a long outage instead of replaying missed checks", async () => {
    const m = await due({ next_check_at: at(-3 * 3600) });
    expect(await claimDue(db, NOW, NOW, 100)).toHaveLength(1);
    await db.exec(sql`UPDATE ${T.monitors} SET claimed_until = NULL`);
    expect(await claimDue(db, NOW, NOW, 100)).toHaveLength(0);
    expect((await getMonitor(m.id)).next_check_at.getTime() - NOW.getTime()).toBeLessThanOrEqual(60_000);
  });

  it("claims bounded batches, oldest due first", async () => {
    const oldest = await due({ next_check_at: at(-50) });
    const middle = await due({ next_check_at: at(-30) });
    await due({ next_check_at: at(-10) });
    expect(ids(await claimDue(db, NOW, NOW, 2))).toEqual([oldest.id, middle.id]);
  });

  it.each(["regular", "confirmation"])("respects the limit for %s claims when table statistics are stale", async (kind) => {
    // Postgres believes the table has one row, so it would run a plain subquery once per monitor.
    const overdue = kind === "regular" ? {} : { confirm_due_at: at(-1) };
    await due(overdue);
    await db.exec(sql`ANALYZE ${T.monitors}`);
    for (let i = 0; i < 8; i++) await due(overdue);
    await db.tx(async (tx) => {
      for (const option of ["enable_hashjoin", "enable_mergejoin"]) await tx.exec(sql`SELECT set_config(${option}, 'off', true)`);
      expect(await (kind === "regular" ? claimDue(tx, NOW, NOW, 2) : claimConfirmations(tx, NOW, 2))).toHaveLength(2);
    });
  });

  it("gives each due monitor to exactly one of two dispatchers on separate connections", async () => {
    overrideConfig({ checks: { maxPerOrg: 100 } });
    const org = await createOrg();
    for (let i = 0; i < 60; i++) await createMonitor(org.id, { next_check_at: at(-1) });
    const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
    try {
      // The first dispatcher holds its row locks in an open transaction while the second one claims.
      const [a, b] = await db.tx(async (first) => {
        const mine = await claimDue(first, NOW, NOW, 40);
        return [mine, await claimDue(new PoolDb(pool), NOW, NOW, 40)];
      });
      expect(a).toHaveLength(40);
      expect(b).toHaveLength(20);
      expect(new Set([...a, ...b].map((r) => r.id)).size).toBe(60);
    } finally {
      await pool.end();
    }
  });

  it("shares slots between organisations and caps each one", async () => {
    overrideConfig({ checks: { maxPerOrg: 3 } });
    const [greedy, small] = [await createOrg(), await createOrg()];
    for (let i = 0; i < 10; i++) await createMonitor(greedy.id, { next_check_at: at(-600) });
    const victim = await createMonitor(small.id, { next_check_at: at(-1) });
    expect(ids(await claimDue(db, NOW, NOW, 2))).toContain(victim.id);
    // One of theirs runs already, so two more fit under the cap, however many slots are free.
    expect(await claimDue(db, NOW, NOW, 100)).toHaveLength(2);
    expect(await claimDue(db, NOW, NOW, 100)).toHaveLength(0);
  });

  it("hands an owed confirmation to one claimer", async () => {
    const m = await due({ confirm_due_at: NOW });
    const claims = await Promise.all(Array.from({ length: 5 }, () => claimConfirmations(db, NOW, 10)));
    expect(claims.flat().map((c) => c.id)).toEqual([m.id]);
  });
});

describe("tick", () => {
  useDatabase();

  const many = async (n: number, attrs: Record<string, unknown> = {}) => {
    const org = await createOrg();
    for (let i = 0; i < n; i++) await createMonitor(org.id, { name: `M${i}`, next_check_at: new Date(Date.now() - 120_000), ...attrs });
  };

  it("checks every due monitor once, in more than one batch", async () => {
    overrideConfig({ checks: { concurrency: 4 } });
    await many(11);
    const report = await tick(services);
    expect(report).toMatchObject({ claimed: 11, probes: 11, errors: 0, skippedBacklog: false });
    expect(await count("check_results")).toBe(11);
    expect(await count("monitors", sql`claimed_until IS NULL AND status = 'up'`)).toBe(11);
    expect((await tick(services)).claimed).toBe(0);
  });

  it("splits the work between overlapping ticks without checking anything twice", async () => {
    overrideConfig({ checks: { concurrency: 3 } });
    await many(20);
    const reports = await Promise.all([tick(services), tick(services), tick(services)]);
    expect(reports.reduce((n, r) => n + r.claimed, 0)).toBe(20);
    expect(await count("check_results")).toBe(20);
  });

  it("never runs more probes at once than allowed", async () => {
    overrideConfig({ checks: { concurrency: 3 } });
    await many(10);
    let active = 0;
    let peak = 0;
    services.prober.probe = async (): Promise<ProbeResult> => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return up();
    };
    await tick(services);
    expect(peak).toBe(3);
  });

  it("stops claiming when its time budget is spent and leaves the rest due", async () => {
    overrideConfig({ checks: { concurrency: 2, startBudgetMs: 30 } });
    await many(10);
    services.prober.probe = async () => {
      await new Promise((r) => setTimeout(r, 40));
      return up();
    };
    expect((await tick(services)).claimed).toBe(2);
    expect(await count("monitors", sql`next_check_at < ${new Date()}`)).toBe(8);
  });

  /** Probes that take a while, with a record of how many of each organisation ran at once. */
  const slowProbes = (ms: number) => {
    const running = new Map<string, number>();
    const peak = new Map<string, number>();
    services.prober.probe = async (target): Promise<ProbeResult> => {
      const org = String((target as unknown as { organization_id: number }).organization_id);
      running.set(org, (running.get(org) ?? 0) + 1);
      peak.set(org, Math.max(peak.get(org) ?? 0, running.get(org)!));
      await new Promise((r) => setTimeout(r, ms));
      running.set(org, running.get(org)! - 1);
      return up();
    };
    return peak;
  };

  it("checks everything of an organisation that is over its share, without exceeding the share", async () => {
    overrideConfig({ checks: { concurrency: 10, maxPerOrg: 4 } });
    await many(15);
    await many(3);
    const peak = slowProbes(60);
    expect(await tick(services)).toMatchObject({ claimed: 18, probes: 18, errors: 0 });
    expect(await count("check_results")).toBe(18);
    expect([...peak.values()].sort()).toEqual([3, 4]);
  });

  it("works through owed confirmations over the organisation's share", async () => {
    overrideConfig({ checks: { concurrency: 10, maxPerOrg: 4 } });
    await many(9, { status: "up", confirm_due_at: new Date(Date.now() - 90_000), next_check_at: new Date(Date.now() + 60_000) });
    slowProbes(40);
    await tick(services);
    expect(await count("monitors", sql`confirm_due_at IS NOT NULL`)).toBe(0);
  });

  it("asks the database again only when a check has finished", async () => {
    overrideConfig({ checks: { concurrency: 10, maxPerOrg: 2 } });
    await many(6);
    slowProbes(300);
    let claims = 0;
    const counting = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "query" && JSON.stringify(args[0]).includes("SKIP LOCKED")) claims++;
          return value.apply(target, args);
        };
      },
    });
    expect((await tick({ ...services, db: counting })).claimed).toBe(6);
    // Two statements (confirmations, due checks) per claim: one claim to begin with, then at most
    // two for each finished check, plus the alert sender's own.
    expect(claims).toBeGreaterThan(0);
    expect(claims).toBeLessThanOrEqual(2 * (1 + 2 * 6) + 2);
  });

  it("ends at once when another instance holds an organisation's whole share", async () => {
    overrideConfig({ checks: { maxPerOrg: 3 } });
    const org = await createOrg();
    for (let i = 0; i < 3; i++) await createMonitor(org.id, { claimed_until: new Date(Date.now() + 60_000), next_check_at: new Date(Date.now() + 60_000) });
    for (let i = 0; i < 2; i++) await createMonitor(org.id, { next_check_at: new Date(Date.now() - 120_000) });
    const started = Date.now();
    expect((await tick(services)).claimed).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("stops at the budget even with an organisation over its share", async () => {
    overrideConfig({ checks: { concurrency: 5, maxPerOrg: 2, startBudgetMs: 250 } });
    await many(10);
    slowProbes(200);
    const { claimed } = await tick(services);
    expect(claimed).toBeGreaterThan(2);
    expect(claimed).toBeLessThan(10);
  });

  it("caps how many checks one tick claims", async () => {
    overrideConfig({ checks: { maxPerTick: 3 } });
    await many(5);
    expect((await tick(services)).claimed).toBe(3);
  });

  it("applies back-pressure when too many checks are in flight", async () => {
    overrideConfig({ checks: { maxInFlight: 3 } });
    await many(3, { claimed_until: new Date(Date.now() + 60_000), next_check_at: new Date(Date.now() + 60_000) });
    await many(1);
    expect(await tick(services)).toMatchObject({ claimed: 0, skippedBacklog: true });
    expect(services.prober.calls).toBe(0);
  });

  it("reports scheduler lag", async () => {
    freezeTime("2026-03-01T12:00:02Z");
    const org = await createOrg();
    await createMonitor(org.id, { next_check_at: new Date("2026-03-01T11:59:56Z") });
    expect((await tick(services)).maxLagMs).toBe(4000);
  });

  it("keeps going when one check blows up, and the lost one is retried after its lease", async () => {
    await many(3);
    let calls = 0;
    services.prober.probe = async () => {
      if (++calls === 1) throw new Error("bug");
      return up();
    };
    expect(await tick(services)).toMatchObject({ claimed: 3, errors: 1 });
    expect(await count("check_results")).toBe(2);
    expect(await count("monitors", sql`claimed_until IS NOT NULL`)).toBe(1);
  });

  it("finishes a confirmation left behind by a function that died", async () => {
    const org = await createOrg();
    const m = await createMonitor(org.id, {
      status: "up",
      consecutive_failures: 2,
      confirm_due_at: new Date(Date.now() - 90_000),
      confirm_claimed_until: new Date(Date.now() - 1000),
      next_check_at: new Date(Date.now() + 60_000),
    });
    services.prober.script = [down()];
    await tick(services);
    expect(await getMonitor(m.id)).toMatchObject({ status: "down", confirm_due_at: null });
    expect(await count("incidents")).toBe(1);
  });

  it("leaves owed confirmations for the next tick when time is up", async () => {
    overrideConfig({ checks: { concurrency: 2, startBudgetMs: 100 } });
    await many(12, { status: "up", confirm_due_at: new Date(Date.now() - 90_000), next_check_at: new Date(Date.now() + 60_000) });
    services.prober.probe = async () => {
      await new Promise((r) => setTimeout(r, 80));
      return up();
    };
    await tick(services);
    expect(await count("check_results")).toBeLessThan(8);
    expect(await count("monitors", sql`confirm_due_at IS NOT NULL`)).toBeGreaterThan(4);
  });

  it("lets only one of several simultaneous manual checks run", async () => {
    const org = await createOrg();
    const m = await createMonitor(org.id, { next_check_at: new Date(Date.now() + 30_000) });
    const ran = await Promise.all([1, 2, 3].map(() => checkMonitorNow(services, m.id)));
    // A later call may start after an earlier one has finished, but never while it runs.
    expect(ran.filter(Boolean).length).toBe(await count("check_results"));
    expect((await getMonitor(m.id)).next_check_at).toEqual(m.next_check_at);
  });
});

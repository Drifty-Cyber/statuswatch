import { beforeEach, describe, expect, it } from "vitest";
import { encrypt } from "@/server/crypto";
import { T } from "@/server/db";
import { deliverDueAlerts } from "@/server/alerts/outbox";
import { recordResult } from "@/server/monitoring/result-processor";
import { checkMonitorNow, runCheck } from "@/server/monitoring/runner";
import type { ProbeResult } from "@/server/net/prober";
import { sql } from "@/server/sql";
import { count, createMonitor, createOrg, db, down, freezeTime, getMonitor, services, up, useDatabase, type Json, type TestOrg } from "./helpers";

const START = Date.UTC(2026, 3, 1, 10);
const minute = (m: number) => new Date(START + m * 60_000);
const bad = (error = "Unexpected status 503"): ProbeResult => ({ ok: false, responseTimeMs: 120, statusCode: 503, error });

describe("incident lifecycle", () => {
  useDatabase();

  let org: TestOrg;
  let id: number;

  beforeEach(async () => {
    org = await createOrg();
    id = (await createMonitor(org.id, { name: "Checkout API", failure_threshold: 2, recovery_threshold: 2 })).id;
    const config = encrypt(JSON.stringify({ email: "ops@example.com" }), `alert_channel:${org.id}`);
    await db.exec(sql`INSERT INTO ${T.alert_channels} (organization_id, type, name, config) VALUES (${org.id}, 'email', 'Ops', ${config})`);
  });

  /** One full check (with its confirmation and alerts) at a given minute. */
  const check = async (m: number) => {
    freezeTime(minute(m));
    expect(await checkMonitorNow(services, id)).toBe(true);
  };
  const incidents = () => db.query<Json>(sql`SELECT * FROM ${T.incidents} WHERE monitor_id = ${id} ORDER BY id`);
  const kinds = async () => (await db.query<{ kind: string }>(sql`SELECT kind FROM ${T.incident_updates} ORDER BY id`)).map((r) => r.kind);
  const subjects = () => services.mailer.sent.map((m) => m.subject);

  it("does not open an incident for a single failure", async () => {
    services.prober.script = [bad(), up()];
    await check(0);
    await check(1);
    expect(await incidents()).toHaveLength(0);
    expect((await getMonitor(id)).status).toBe("up");
    expect(subjects()).toEqual([]);
  });

  it("does not open an incident when the confirmation check passes", async () => {
    services.prober.script = [up(), bad(), bad(), up()];
    for (const m of [0, 1, 2]) await check(m);
    expect(services.prober.calls).toBe(4);
    expect(await incidents()).toHaveLength(0);
    expect(await getMonitor(id)).toMatchObject({ status: "up", consecutive_failures: 0, confirm_due_at: null });
    expect(await count("check_results", sql`is_confirmation`)).toBe(1);
  });

  it("opens one incident after N failures confirmed by a second check, and alerts once", async () => {
    services.prober.script = [up(), bad(), bad(), down("Timed out")];
    for (const m of [0, 1, 2]) await check(m);
    const [incident, ...rest] = await incidents();
    expect(rest).toEqual([]);
    expect(incident).toMatchObject({ source: "auto", title: "Checkout API is down", resolved_at: null, impact: "major" });
    expect((await getMonitor(id)).status).toBe("down");
    expect(await kinds()).toEqual(["opened"]);
    expect(services.mailer.sent).toHaveLength(1);
    expect(services.mailer.sent[0]).toMatchObject({ to: "ops@example.com", subject: "[DOWN] Checkout API is down" });
    expect(await count("alert_deliveries", sql`status = 'sent'`)).toBe(1);
  });

  it("keeps one open incident while the monitor stays down", async () => {
    services.prober.script = [up(), bad()];
    for (let m = 0; m <= 6; m++) await check(m);
    expect(await incidents()).toHaveLength(1);
    expect(services.mailer.sent).toHaveLength(1);
  });

  it("resolves after M consecutive successes, with a timeline and a resolved alert", async () => {
    services.prober.script = [up(), bad(), bad(), bad(), up(), bad(), up(), up()];
    for (const m of [0, 1, 2, 5, 6, 7]) await check(m);
    expect((await getMonitor(id)).status).toBe("down");
    await check(8);
    expect((await getMonitor(id)).status).toBe("up");
    const [incident] = await incidents();
    expect(incident).toMatchObject({ status: "resolved", resolved_at: minute(8) });
    expect(await kinds()).toEqual(["opened", "resolved"]);
    expect(subjects()).toEqual(["[DOWN] Checkout API is down", "[RESOLVED] Checkout API is down"]);
  });

  it("records but never opens incidents during a maintenance window", async () => {
    const [w] = await db.query<{ id: number }>(sql`
      INSERT INTO ${T.maintenance_windows} (organization_id, title, starts_at, ends_at) VALUES (${org.id}, 'DB upgrade', ${minute(0)}, ${minute(60)}) RETURNING id`);
    await db.exec(sql`INSERT INTO ${T.maintenance_window_monitors} (maintenance_window_id, monitor_id, organization_id) VALUES (${w.id}, ${id}, ${org.id})`);
    services.prober.script = [bad()];
    for (let m = 0; m <= 5; m++) await check(m);
    expect(await incidents()).toHaveLength(0);
    expect(await count("check_results")).toBe(6);
    expect((await getMonitor(id)).consecutive_failures).toBe(6);
    expect(subjects()).toEqual([]);
    // The window is over: the next failure is confirmed and reported.
    await check(60);
    expect(await incidents()).toHaveLength(1);
  });

  it("clears the claim after a check and skips paused monitors", async () => {
    await check(0);
    expect((await getMonitor(id)).claimed_until).toBeNull();
    const lease = minute(9);
    await db.exec(sql`UPDATE ${T.monitors} SET is_paused = true, claimed_until = ${lease}, confirm_due_at = ${minute(1)} WHERE id = ${id}`);
    expect(await runCheck(services, { id, lease, scheduledFor: null, confirmation: false })).toBeNull();
    expect(await count("check_results")).toBe(1);
    expect(await getMonitor(id)).toMatchObject({ claimed_until: null, confirm_due_at: null });
  });

  /** Puts the monitor one failed confirmation away from an incident, claimed until the given minute. */
  const owe = async (lease: Date) => {
    await db.exec(sql`UPDATE ${T.monitors} SET status = 'up', is_paused = false, confirm_due_at = ${minute(0)}, confirm_claimed_until = ${lease} WHERE id = ${id}`);
    return { id, lease, scheduledFor: null, confirmation: true };
  };

  it("ignores a confirmation that was already settled by another run", async () => {
    freezeTime(minute(0));
    const stale = await owe(minute(1));
    services.prober.script = [up(), bad()];
    expect(await runCheck(services, { ...stale })).toMatchObject({ status: "up" });
    expect(await runCheck(services, { ...stale })).toBeNull();
    expect(services.prober.calls).toBe(1);
    expect((await getMonitor(id)).status).toBe("up");
    expect(await count("incidents")).toBe(0);
  });

  it("ignores a result whose claim was taken over while the probe ran", async () => {
    freezeTime(minute(0));
    const work = await owe(minute(1));
    services.prober.probe = async () => {
      await db.exec(sql`UPDATE ${T.monitors} SET confirm_claimed_until = ${minute(5)} WHERE id = ${id}`);
      return bad();
    };
    expect(await runCheck(services, work)).toBeNull();
    expect(await count("incidents")).toBe(0);
    expect(await count("check_results")).toBe(0);
  });

  it("drops the result of a check whose monitor was paused or deleted meanwhile", async () => {
    services.prober.probe = async () => {
      await db.exec(sql`UPDATE ${T.monitors} SET is_paused = true WHERE id = ${id}`);
      return bad();
    };
    freezeTime(minute(0));
    expect(await runCheck(services, await owe(minute(1)))).toBeNull();
    services.prober.probe = async () => {
      await db.exec(sql`DELETE FROM ${T.monitors} WHERE id = ${id}`);
      return bad();
    };
    expect(await runCheck(services, await owe(minute(1)))).toBeNull();
    expect(await count("incidents")).toBe(0);
  });

  it("opens exactly one incident when many confirmations finish at the same moment", async () => {
    await Promise.all(
      Array.from({ length: 8 }, () => recordResult(db, { id, organizationId: org.id }, bad(), { scheduledFor: null, confirmation: true, at: minute(0) })),
    );
    expect(await incidents()).toHaveLength(1);
    expect(await count("state_changes")).toBe(0); // pending to down is not a change
    expect(await count("alert_deliveries")).toBe(1);
    expect((await getMonitor(id)).consecutive_failures).toBe(8);
  });

  it("saves nothing at all when a later step fails", async () => {
    // An incident title longer than the column makes the insert fail after the result was written.
    await db.exec(sql`UPDATE ${T.monitors} SET last_response_ms = 7 WHERE id = ${id}`);
    const tooLong: ProbeResult = { ...bad(), error: "x".repeat(300) };
    await expect(recordResult(db, { id, organizationId: org.id }, tooLong, { scheduledFor: null, confirmation: true, at: minute(0) })).rejects.toThrow();
    expect(await count("check_results")).toBe(0);
    expect(await getMonitor(id)).toMatchObject({ status: "pending", last_response_ms: 7 });
  });

  describe("flapping", () => {
    beforeEach(async () => {
      await db.exec(sql`UPDATE ${T.monitors} SET failure_threshold = 1, recovery_threshold = 1, status = 'up' WHERE id = ${id}`);
    });

    const record = async (result: ProbeResult, confirmation: boolean, at: Date) => {
      await recordResult(db, { id, organizationId: org.id }, result, { scheduledFor: null, confirmation, at });
      freezeTime(at);
      await deliverDueAlerts(services);
    };
    /** Down (through a confirmation), then up again. */
    const bounce = async (m: number) => {
      await record(bad(), false, minute(m));
      await record(bad(), true, new Date(minute(m).getTime() + 5000));
      await record(up(), false, minute(m + 1));
    };

    it("sends one flapping alert instead of a storm, while incidents stay truthful", async () => {
      await bounce(0);
      expect(services.mailer.sent).toHaveLength(2);
      await bounce(3);
      expect((await getMonitor(id)).is_flapping).toBe(true);
      expect(subjects().at(-1)).toContain("[FLAPPING]");
      const before = services.mailer.sent.length;
      await bounce(6);
      await bounce(9);
      expect(services.mailer.sent).toHaveLength(before);
      const all = await incidents();
      expect(all).toHaveLength(4);
      expect(all.every((i) => i.resolved_at !== null)).toBe(true);
      expect((await kinds()).filter((k) => k === "flapping")).toHaveLength(1);
    });

    it("clears the flag after a quiet window", async () => {
      await bounce(0);
      await bounce(3);
      await record(up(), false, minute(40));
      expect((await getMonitor(id)).is_flapping).toBe(false);
    });

    /** Flapping, then down for good from minute 6. */
    const flapThenStayDown = async () => {
      await bounce(0);
      await bounce(3);
      await record(bad(), false, minute(6));
      await record(bad(), true, minute(6));
      expect(await getMonitor(id)).toMatchObject({ status: "down", is_flapping: true });
    };
    const maintain = async (from: number, to: number) => {
      const [w] = await db.query<{ id: number }>(sql`
        INSERT INTO ${T.maintenance_windows} (organization_id, title, starts_at, ends_at) VALUES (${org.id}, 'Upgrade', ${minute(from)}, ${minute(to)}) RETURNING id`);
      await db.exec(sql`INSERT INTO ${T.maintenance_window_monitors} (maintenance_window_id, monitor_id, organization_id) VALUES (${w.id}, ${id}, ${org.id})`);
    };

    it("sends the down alert it held back once the monitor settles down, exactly once", async () => {
      await flapThenStayDown();
      const before = subjects().length;
      await record(bad(), false, minute(20));
      expect(subjects()).toHaveLength(before);
      for (const m of [40, 41, 42]) await record(bad(), false, minute(m));
      expect((await getMonitor(id)).is_flapping).toBe(false);
      expect(subjects().slice(before)).toEqual(["[DOWN] Checkout API is down"]);
      const open = (await incidents()).filter((i) => i.resolved_at === null);
      expect(open).toHaveLength(1);
      expect(await count("alert_deliveries", sql`incident_id = ${open[0].id} AND event = 'opened'`)).toBe(1);
      // Alerts work normally again.
      await record(up(), false, minute(50));
      expect(subjects().slice(before)).toEqual(["[DOWN] Checkout API is down", "[RESOLVED] Checkout API is down"]);
    });

    it("sends the down alert when the change that tipped it into flapping was the final one", async () => {
      await db.exec(sql`INSERT INTO ${T.state_changes} (monitor_id, organization_id, from_status, to_status, changed_at)
        SELECT ${id}::bigint, ${org.id}::bigint, 'up', 'down', ${minute(-1)}::timestamptz FROM generate_series(1, 3)`);
      await record(bad(), false, minute(0));
      await record(bad(), true, minute(0));
      expect(subjects()).toEqual(["[FLAPPING] Checkout API is down"]);
      await record(bad(), false, minute(31));
      await record(bad(), false, minute(32));
      expect(subjects()).toEqual(["[FLAPPING] Checkout API is down", "[DOWN] Checkout API is down"]);
    });

    it("says so once when it settles up after a flapping alert", async () => {
      for (const m of [0, 3, 6]) await bounce(m);
      const before = subjects().length;
      expect(subjects().at(-1)).toContain("[FLAPPING]");
      for (const m of [40, 41]) await record(up(), false, minute(m));
      expect(subjects().slice(before)).toEqual(["[RESOLVED] Checkout API is down"]);
    });

    it("keeps quiet during maintenance and reports what is still true afterwards", async () => {
      await flapThenStayDown();
      await maintain(30, 60);
      const before = subjects().length;
      for (const m of [40, 50, 59]) await record(bad(), false, minute(m));
      expect(subjects()).toHaveLength(before);
      for (const m of [60, 61]) await record(bad(), false, minute(m));
      expect(subjects().slice(before)).toEqual(["[DOWN] Checkout API is down"]);
    });

    it("says nothing about an incident somebody already resolved by hand", async () => {
      await flapThenStayDown();
      await db.exec(sql`UPDATE ${T.incidents} SET resolved_at = ${minute(8)}, status = 'resolved' WHERE resolved_at IS NULL`);
      const before = subjects().length;
      await record(bad(), false, minute(40));
      expect(subjects()).toHaveLength(before);
      expect((await getMonitor(id)).is_flapping).toBe(false);
    });
  });
});

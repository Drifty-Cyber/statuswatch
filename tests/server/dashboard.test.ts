import { describe, expect, it } from "vitest";
import { T } from "@/server/db";
import { sql } from "@/server/sql";
import { call, createMonitor, db, orgWithMember, useDatabase } from "./helpers";

useDatabase();

async function result(monitor: number, org: number, minutesAgo: number, ok: boolean, ms: number): Promise<void> {
  await db.exec(sql`INSERT INTO ${T.check_results} (monitor_id, organization_id, checked_at, ok, response_time_ms)
    VALUES (${monitor}, ${org}, ${new Date(Date.now() - minutesAgo * 60_000)}, ${ok}, ${ms})`);
}

async function openIncident(org: number, monitor: number, title: string): Promise<void> {
  await db.exec(sql`INSERT INTO ${T.incidents} (organization_id, monitor_id, title, status, impact, source, started_at)
    VALUES (${org}, ${monitor}, ${title}, 'investigating', 'major', 'manual', ${new Date()})`);
}

describe("dashboard", () => {
  it("summarises only the organisation, for members too", async () => {
    const { org, token } = await orgWithMember("member");
    const web = await createMonitor(org.id, { name: "Web", status: "up" });
    const down = await createMonitor(org.id, { name: "Down one", status: "down" });
    await createMonitor(org.id, { name: "Zed", is_paused: true });
    for (let i = 0; i < 4; i++) await result(web.id, org.id, i + 1, i < 3, 100 * (i + 1));
    await openIncident(org.id, down.id, "Down one is down");

    const other = await orgWithMember();
    const theirs = await createMonitor(other.org.id, { name: "Theirs" });
    await result(theirs.id, other.org.id, 1, false, 5);
    await openIncident(other.org.id, theirs.id, "Their incident");

    const data = (await call("GET", `/orgs/${org.slug}/dashboard`, { token })).body.data;
    expect(data.counts).toEqual({ up: 1, down: 1, pending: 0, paused: 1 });
    expect(data.uptime_24h).toBe(75);
    expect(data.checks_24h).toBe(4);
    expect(data.open_incidents.map((i: { title: string; monitor: string }) => [i.title, i.monitor])).toEqual([["Down one is down", "Down one"]]);
    expect(data.monitors.map((m: { name: string }) => m.name)).toEqual(["Down one", "Web", "Zed"]);
    expect(data.monitors[1]).toMatchObject({ uptime_24h: 75, uptime_30d: 75, avg_ms_24h: 250 });
    expect(JSON.stringify(data)).not.toContain("Their");
    expect((await call("GET", `/orgs/${other.org.slug}/dashboard`, { token })).status).toBe(404);
    expect((await call("GET", `/orgs/${org.slug}/dashboard`)).status).toBe(401);
  });

  it("is empty without monitors", async () => {
    const { org, token } = await orgWithMember();
    const data = (await call("GET", `/orgs/${org.slug}/dashboard`, { token })).body.data;
    expect(data).toMatchObject({ uptime_24h: null, checks_24h: 0, monitors: [], open_incidents: [] });
  });
});

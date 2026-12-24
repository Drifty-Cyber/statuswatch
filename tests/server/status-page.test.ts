import { beforeEach, describe, expect, it } from "vitest";
import { T } from "@/server/db";
import { clearStatusPageCache } from "@/server/handlers/status-page";
import { runRollups } from "@/server/monitoring/rollups";
import { sql } from "@/server/sql";
import { call, createMonitor, createOrg, db, freezeTime, orgWithMember, useDatabase, type TestOrg } from "./helpers";

useDatabase();

let org: TestOrg;
let api: number;
let hidden: number;
let url: string;

beforeEach(async () => {
  clearStatusPageCache();
  freezeTime("2026-05-20T12:30:00Z");
  org = (await orgWithMember()).org;
  api = (await createMonitor(org.id, { name: "API", url: "https://secret-backend.example.com/health?token=abc", status: "up", last_error: "TLS error on 10.0.0.1" })).id;
  hidden = (await createMonitor(org.id, { name: "Internal admin", is_public: false })).id;
  url = `/status/${org.slug}`;
});

const page = async () => (await call("GET", url)).body.data;
const ago = (days: number, minutes = 0) => new Date(Date.now() - days * 86_400_000 - minutes * 60_000);

async function result(checkedAt: Date, ok: boolean, monitor = api): Promise<void> {
  await db.exec(sql`INSERT INTO ${T.check_results} (monitor_id, organization_id, checked_at, ok, response_time_ms)
    VALUES (${monitor}, ${org.id}, ${checkedAt}, ${ok}, 100)`);
}

async function incident(title: string, o: { monitor?: number | null; source?: string; public?: boolean; impact?: string; started?: Date; resolved?: Date | null; message?: string; kind?: string } = {}): Promise<void> {
  const [row] = await db.query<{ id: number }>(sql`
    INSERT INTO ${T.incidents} (organization_id, monitor_id, title, status, impact, source, is_public, started_at, resolved_at)
    VALUES (${org.id}, ${o.monitor ?? null}, ${title}, ${o.resolved ? "resolved" : "investigating"}, ${o.impact ?? "minor"},
      ${o.source ?? "manual"}, ${o.public ?? true}, ${o.started ?? new Date()}, ${o.resolved ?? null}) RETURNING id`);
  await db.exec(sql`INSERT INTO ${T.incident_updates} (incident_id, organization_id, status, kind, message, created_at)
    VALUES (${row.id}, ${org.id}, 'investigating', ${o.kind ?? "opened"}, ${o.message ?? "Looking into it."}, ${new Date()})`);
}

async function maintenance(title: string, starts: Date, ends: Date, monitor = api): Promise<void> {
  const [row] = await db.query<{ id: number }>(sql`
    INSERT INTO ${T.maintenance_windows} (organization_id, title, starts_at, ends_at) VALUES (${org.id}, ${title}, ${starts}, ${ends}) RETURNING id`);
  await db.exec(sql`INSERT INTO ${T.maintenance_window_monitors} (maintenance_window_id, monitor_id, organization_id) VALUES (${row.id}, ${monitor}, ${org.id})`);
}

describe("status page", () => {
  it("shows public components with 90 daily bars and a cache header", async () => {
    const res = await call("GET", url);
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ "Cache-Control": "public, max-age=30" });
    const data = res.body.data;
    expect(data.overall).toBe("operational");
    expect(data.title).toBe(org.name);
    expect(data.components.map((c: { name: string }) => c.name)).toEqual(["API"]);
    expect(data.components[0].days).toHaveLength(90);
    expect(data.components[0].days.at(-1).date).toBe("2026-05-20");
    expect(Object.keys(data.components[0]).sort()).toEqual(["days", "id", "name", "status", "uptime_90d"]);
  });

  it("never exposes targets, errors or private monitors", async () => {
    await result(ago(0, 5), false, hidden);
    const body = JSON.stringify((await call("GET", url)).body);
    for (const secret of ["secret-backend", "token=abc", "10.0.0.1", "Internal admin", "last_error"]) expect(body).not.toContain(secret);
  });

  it("computes daily uptime from rollups and today from raw results", async () => {
    for (const [i, ok] of [true, false, true, true].entries()) await result(new Date(Date.UTC(2026, 4, 19, 9, i)), ok);
    await result(ago(0, 5), false);
    await runRollups(db, new Date(), 48, 3);
    const days = Object.fromEntries((await page()).components[0].days.map((d: { date: string; uptime: number | null }) => [d.date, d.uptime]));
    expect(days["2026-05-19"]).toBe(75);
    expect(days["2026-05-20"]).toBe(0);
    expect(days["2026-05-18"]).toBeNull();
  });

  it("shows public incidents with a sanitised automatic timeline and hides private ones", async () => {
    await incident("API is down", { monitor: api, source: "auto", impact: "major", message: "Blocked: target resolves to 10.0.0.1" });
    await incident("Internal only", { public: false });
    await incident("Old outage", { started: ago(3), resolved: ago(3), message: "We fixed it." });
    await incident("Ancient outage", { started: ago(20), resolved: ago(20) });
    const data = await page();
    expect(data.overall).toBe("partial_outage");
    expect(data.active_incidents.map((i: { title: string }) => i.title)).toEqual(["API is down"]);
    expect(data.active_incidents[0].updates[0].message).toBe("We are investigating degraded availability.");
    expect(data.recent_incidents.map((i: { title: string }) => i.title)).toEqual(["Old outage"]);
    expect(data.recent_incidents[0].updates[0].message).toBe("We fixed it.");
    expect(JSON.stringify(data)).not.toMatch(/10\.0\.0\.1|Internal only/);
  });

  it("hides the automatic incident of a monitor that is private now", async () => {
    await incident("Internal admin is down", { monitor: hidden, source: "auto" });
    const data = await page();
    expect(data.active_incidents).toEqual([]);
    expect(data.overall).toBe("operational");
  });

  it("keeps the incident of a private monitor hidden after the monitor is deleted", async () => {
    const { org, token } = await orgWithMember("owner");
    const monitor = await createMonitor(org.id, { name: "Secret billing", is_public: false });
    await db.exec(sql`
      INSERT INTO ${T.incidents} (organization_id, monitor_id, title, status, impact, source, is_public, started_at)
      VALUES (${org.id}, ${monitor.id}, 'Secret billing is down', 'investigating', 'major', 'auto', true, ${new Date()})`);
    expect((await call("DELETE", `/orgs/${org.slug}/monitors/${monitor.id}`, { token })).status).toBe(204);

    clearStatusPageCache();
    expect(JSON.stringify((await call("GET", `/status/${org.slug}`)).body)).not.toContain("Secret billing");
  });

  it("reports maintenance and unknown or down components", async () => {
    await maintenance("DB upgrade", ago(0, 10), ago(0, -60));
    await maintenance("Network work", ago(-2), ago(-2, -60));
    await maintenance("Far away", ago(-20), ago(-21));
    const data = await page();
    expect(data.components[0].status).toBe("maintenance");
    expect(data.overall).toBe("maintenance");
    expect(data.maintenance.map((w: { title: string }) => w.title)).toEqual(["DB upgrade", "Network work"]);
    expect(data.maintenance.map((w: { in_progress: boolean }) => w.in_progress)).toEqual([true, false]);
  });

  it("escalates to a major outage", async () => {
    await createMonitor(org.id, { name: "B", status: "down" });
    await createMonitor(org.id, { name: "C", status: "down" });
    expect((await page()).overall).toBe("major_outage");
    clearStatusPageCache();
    await db.exec(sql`UPDATE ${T.monitors} SET status = 'up'`);
    await incident("Everything", { impact: "critical" });
    expect((await page()).overall).toBe("major_outage");
  });

  it("serves a cached payload for 30 seconds but re-checks that the page is public", async () => {
    const first = await page();
    await db.exec(sql`UPDATE ${T.monitors} SET name = 'Renamed' WHERE id = ${api}`);
    freezeTime("2026-05-20T12:30:29Z");
    expect(await page()).toEqual(first);
    freezeTime("2026-05-20T12:30:30Z");
    expect((await page()).components[0].name).toBe("Renamed");

    await db.exec(sql`UPDATE ${T.organizations} SET status_page_public = false WHERE id = ${org.id}`);
    expect((await call("GET", url)).status).toBe(404);
  });

  it("returns 404 for private, malformed and unknown slugs", async () => {
    const closed = await createOrg({ public: false });
    for (const slug of [closed.slug, "NOT_A_SLUG", "unknown-org", "a".repeat(61), "x%27--"]) {
      expect((await call("GET", `/status/${slug}`)).status).toBe(404);
    }
  });

  it("only shows the requested organisation", async () => {
    const other = (await orgWithMember()).org;
    await createMonitor(other.id, { name: "Other company API" });
    expect(JSON.stringify(await page())).not.toContain("Other company API");
    expect(JSON.stringify((await call("GET", `/status/${other.slug}`)).body)).toContain("Other company API");
  });

  it("rate-limits requests per IP", async () => {
    for (let i = 0; i < 120; i++) expect((await call("GET", url)).status).toBe(200);
    expect((await call("GET", url)).status).toBe(429);
  });
});

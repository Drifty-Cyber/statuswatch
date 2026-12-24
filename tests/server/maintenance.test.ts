import { describe, expect, it } from "vitest";
import { T } from "@/server/db";
import { sql } from "@/server/sql";
import { call, count, createMonitor, createOrg, db, freezeTime, orgWithMember, useDatabase } from "./helpers";

useDatabase();

const NOW = "2026-03-05T10:00:00.000Z";
const at = (hours: number) => new Date(Date.parse(NOW) + hours * 3_600_000).toISOString();

async function setup() {
  freezeTime(NOW);
  const admin = await orgWithMember("admin");
  const monitor = await createMonitor(admin.org.id, { name: "Web" });
  const base = `/orgs/${admin.org.slug}/maintenance`;
  const payload = { title: "Upgrade", starts_at: at(1), ends_at: at(2), monitor_ids: [monitor.id] };
  return { ...admin, monitor, base, payload };
}

async function windowRow(orgId: number, title: string, startsAt: string, endsAt: string) {
  const [row] = await db.query<{ id: number }>(sql`INSERT INTO ${T.maintenance_windows} (organization_id, title, starts_at, ends_at)
    VALUES (${orgId}, ${title}, ${new Date(startsAt)}, ${new Date(endsAt)}) RETURNING id`);
  return row.id;
}

describe("maintenance windows", () => {
  it("schedules, edits and deletes", async () => {
    const { org, token, base, payload, monitor } = await setup();
    const created = await call("POST", base, { token, body: { ...payload, description: "Database" } });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ state: "scheduled", description: "Database", monitors: [{ id: monitor.id, name: "Web" }], starts_at: at(1) });
    const id = created.body.data.id;

    const second = await createMonitor(org.id, { name: "API" });
    const edited = await call("PATCH", `${base}/${id}`, { token, body: { title: "Bigger upgrade", description: null, monitor_ids: [second.id] } });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({ title: "Bigger upgrade", description: null, ends_at: at(2), monitors: [{ id: second.id, name: "API" }] });
    expect((await call("PATCH", `${base}/${id}`, { token, body: { starts_at: at(-1) } })).body.data.state).toBe("in_progress");

    expect((await call("DELETE", `${base}/${id}`, { token })).status).toBe(204);
    expect(await count("maintenance_windows")).toBe(0);
    expect(await count("maintenance_window_monitors")).toBe(0);
    expect((await call("DELETE", `${base}/${id}`, { token })).status).toBe(404);
  });

  it("validates windows", async () => {
    const { token, base, payload } = await setup();
    const cases: [Record<string, unknown>, string][] = [
      [{ ends_at: "2020-01-01T00:00:00Z" }, "ends_at"],
      [{ ends_at: payload.starts_at }, "ends_at"],
      [{ starts_at: "2098-12-01T00:00:00Z", ends_at: "2099-01-01T00:00:00Z" }, "ends_at"],
      [{ starts_at: at(0), ends_at: at(7 * 24 + 0.001) }, "ends_at"],
      [{ monitor_ids: [] }, "monitor_ids"],
      [{ monitor_ids: ["1"] }, "monitor_ids"],
      [{ monitor_ids: [999999] }, "monitor_ids.0"],
      [{ starts_at: "tomorrow" }, "starts_at"],
      [{ title: "ab" }, "title"],
      [{ description: "x".repeat(2001) }, "description"],
    ];
    for (const [override, field] of cases) {
      const response = await call("POST", base, { token, body: { ...payload, ...override }, ip: "203.0.113.9" });
      expect(response.status, field).toBe(422);
      expect(response.body.errors).toHaveProperty([field]);
    }
    expect(await count("maintenance_windows")).toBe(0);
    expect((await call("POST", base, { token, body: { ...payload, starts_at: at(0), ends_at: at(7 * 24) } })).status).toBe(201);
  });

  it("checks a partial update against the stored dates", async () => {
    const { token, base, payload } = await setup();
    const id = (await call("POST", base, { token, body: payload })).body.data.id;
    for (const body of [{ ends_at: at(0.5) }, { starts_at: at(3) }, { ends_at: at(24 * 9) }, { ends_at: null }, { monitor_ids: null }, { monitor_ids: [999999] }]) {
      expect((await call("PATCH", `${base}/${id}`, { token, body })).status, JSON.stringify(body)).toBe(422);
    }
    expect((await call("GET", base, { token })).body.data[0]).toMatchObject({ starts_at: at(1), ends_at: at(2) });
    expect(await count("maintenance_window_monitors")).toBe(1);
  });

  it("lists windows that ended within 30 days, newest first", async () => {
    const { org, token, base } = await setup();
    await windowRow(org.id, "Old", at(-24 * 32), at(-24 * 31));
    await windowRow(org.id, "Recent", at(-24 * 29), at(-24 * 28));
    await windowRow(org.id, "Later", at(5), at(6));
    const list = (await call("GET", base, { token })).body.data;
    expect(list.map((w: { title: string }) => w.title)).toEqual(["Later", "Recent"]);
    expect(list[1]).toMatchObject({ state: "completed", monitors: [] });
  });

  it("lets members read but not write", async () => {
    const { org, token, base, payload } = await setup();
    const id = (await call("POST", base, { token, body: payload })).body.data.id;
    const member = await orgWithMember("member", org);
    expect((await call("GET", base, { token: member.token })).status).toBe(200);
    expect((await call("POST", base, { token: member.token, body: payload })).status).toBe(403);
    expect((await call("PATCH", `${base}/${id}`, { token: member.token, body: { title: "nope" } })).status).toBe(403);
    expect((await call("DELETE", `${base}/${id}`, { token: member.token })).status).toBe(403);
  });

  it("keeps organisations apart", async () => {
    const { token, base, payload } = await setup();
    const other = await createOrg();
    const theirMonitor = await createMonitor(other.id);
    const theirs = await windowRow(other.id, "Theirs", at(0), at(1));

    const sneaky = await call("POST", base, { token, body: { ...payload, monitor_ids: [payload.monitor_ids[0], theirMonitor.id] } });
    expect(sneaky.status).toBe(422);
    expect(sneaky.body.errors).toHaveProperty(["monitor_ids.1"]);
    expect((await call("PATCH", `${base}/${theirs}`, { token, body: { title: "pwned" } })).status).toBe(404);
    expect((await call("PATCH", `${base}/${theirs}`, { token, body: { title: "" } })).status).toBe(404);
    expect((await call("DELETE", `${base}/${theirs}`, { token })).status).toBe(404);
    expect((await call("GET", `/orgs/${other.slug}/maintenance`, { token })).status).toBe(404);
    expect((await call("GET", base, { token })).body.data).toEqual([]);
    expect(await count("maintenance_windows", sql`id = ${theirs} AND title = 'Theirs'`)).toBe(1);
  });
});

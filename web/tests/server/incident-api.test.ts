import { describe, expect, it, vi } from "vitest";
import { sealConfig } from "@/server/alerts/sender";
import { T } from "@/server/db";
import { sql } from "@/server/sql";
import { call, count, createMonitor, createOrg, db, freezeTime, orgWithMember, services, useDatabase } from "./helpers";

useDatabase();

async function setup() {
  const owner = await orgWithMember("admin");
  return { ...owner, base: `/orgs/${owner.org.slug}/incidents` };
}

async function emailChannel(orgId: number, email = "ops@example.com") {
  await db.exec(sql`INSERT INTO ${T.alert_channels} (organization_id, type, name, config)
    VALUES (${orgId}, 'email', 'Ops', ${sealConfig({ email }, orgId)})`);
}

async function otherIncident(orgId: number) {
  const [row] = await db.query<{ id: number }>(sql`INSERT INTO ${T.incidents} (organization_id, title, status, impact, source, started_at)
    VALUES (${orgId}, 'Other', 'investigating', 'minor', 'manual', ${new Date()}) RETURNING id`);
  return row.id;
}

describe("incidents", () => {
  it("creates a manual incident with a timeline and alerts the team", async () => {
    const { org, token, base } = await setup();
    await emailChannel(org.id);
    const monitor = await createMonitor(org.id);

    const response = await call("POST", base, { token, body: { title: "Payments delayed", message: "Our card processor is slow.", impact: "minor", monitor_id: monitor.id } });

    expect(response.status).toBe(201);
    const data = response.body.data;
    expect(data).toMatchObject({ source: "manual", status: "investigating", is_public: true, resolved_at: null, monitor: { id: monitor.id, name: "Website" } });
    expect(data.updates).toHaveLength(1);
    expect(data.updates[0]).toMatchObject({ kind: "opened", message: "Our card processor is slow." });
    expect(services.mailer.sent).toHaveLength(1);
    expect(services.mailer.sent[0].subject).toBe("[DOWN] Payments delayed");
    expect(services.mailer.sent[0].text).toContain(`https://statuswatch.test/app/${org.slug}/incidents/${data.id}`);
  });

  it("posts updates, resolves once and refuses more", async () => {
    const { org, token, base } = await setup();
    await emailChannel(org.id);
    freezeTime("2026-03-05T10:00:00Z");
    const id = (await call("POST", base, { token, body: { title: "Login errors", message: "Looking into it" } })).body.data.id;

    vi.setSystemTime(new Date("2026-03-05T10:05:00Z"));
    const identified = await call("POST", `${base}/${id}/updates`, { token, body: { status: "identified", message: "Bad deploy" } });
    expect(identified.status).toBe(200);
    expect(identified.body.data).toMatchObject({ status: "identified", duration_seconds: 300 });
    expect(services.mailer.sent).toHaveLength(1);

    const resolved = await call("POST", `${base}/${id}/updates`, { token, body: { status: "resolved", message: "Rolled back" } });
    expect(resolved.body.data.resolved_at).toBe("2026-03-05T10:05:00.000Z");
    expect(resolved.body.data.updates.map((u: { kind: string }) => u.kind)).toEqual(["opened", "update", "resolved"]);
    expect(services.mailer.sent.map((m) => m.subject)).toEqual(["[DOWN] Login errors", "[RESOLVED] Login errors"]);

    const again = await call("POST", `${base}/${id}/updates`, { token, body: { status: "monitoring", message: "again" } });
    expect(again.status).toBe(422);
    expect(again.body.message).toBe("This incident is already resolved.");
  });

  it("lets only one of two simultaneous resolutions through", async () => {
    const { org, token, base } = await setup();
    await emailChannel(org.id);
    for (let i = 0; i < 5; i++) {
      const id = (await call("POST", base, { token, body: { title: `Race ${i}`, message: "x" } })).body.data.id;
      const results = await Promise.all(
        ["a", "b"].map((message) => call("POST", `${base}/${id}/updates`, { token, body: { status: "resolved", message } })),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
      expect(await count("incident_updates", sql`incident_id = ${id} AND kind = 'resolved'`)).toBe(1);
      expect(await count("alert_deliveries", sql`incident_id = ${id} AND event = 'resolved'`)).toBe(1);
    }
  });

  it("filters and paginates", async () => {
    const { org, token, base } = await setup();
    const open = (await call("POST", base, { token, body: { title: "Open one", message: "x" } })).body.data.id;
    const done = (await call("POST", base, { token, body: { title: "Done one", message: "x" } })).body.data.id;
    await call("POST", `${base}/${done}/updates`, { token, body: { status: "resolved", message: "ok" } });

    const ids = async (query: Record<string, string>) => (await call("GET", base, { token, query })).body.data.map((i: { id: number }) => i.id);
    expect(await ids({ state: "open" })).toEqual([open]);
    expect(await ids({ state: "resolved" })).toEqual([done]);
    expect((await ids({})).sort()).toEqual([open, done].sort());

    for (const state of ["", "nope", "open' OR 1=1"]) expect((await call("GET", base, { token, query: { state } })).status).toBe(422);

    await db.exec(sql`INSERT INTO ${T.incidents} (organization_id, title, status, impact, source, started_at)
      SELECT ${org.id}, 'bulk', 'investigating', 'minor', 'manual', ${new Date(0)} FROM generate_series(1, 50)`);
    const second = await call("GET", base, { token, query: { page: "2" } });
    expect(second.body.meta).toEqual({ current_page: 2, last_page: 2, total: 52 });
    expect(second.body.data).toHaveLength(2);
    for (const page of ["0", "-1", "abc", "1e9", "99999999999999999999"]) {
      expect((await call("GET", base, { token, query: { page } })).body.meta.current_page).toBe(1);
    }
  });

  it("validates input", async () => {
    const { token, base } = await setup();
    const response = await call("POST", base, { token, body: { title: "ab", status: "resolved", impact: "huge", is_public: "maybe", monitor_id: "x" } });
    expect(response.status).toBe(422);
    expect(Object.keys(response.body.errors).sort()).toEqual(["impact", "is_public", "message", "monitor_id", "status", "title"]);
    for (const monitor_id of [0, -5, 999999]) {
      const bad = await call("POST", base, { token, body: { title: "Valid title", message: "x", monitor_id } });
      expect(bad.body.errors).toHaveProperty("monitor_id");
    }
    expect(await count("incidents")).toBe(0);
  });

  it("lets members read but not write", async () => {
    const { org, base, token } = await setup();
    const id = (await call("POST", base, { token, body: { title: "Real one", message: "x" } })).body.data.id;
    const member = await orgWithMember("member", org);

    expect((await call("GET", base, { token: member.token })).status).toBe(200);
    expect((await call("GET", `${base}/${id}`, { token: member.token })).status).toBe(200);
    expect((await call("POST", base, { token: member.token, body: { title: "Nope", message: "x" } })).status).toBe(403);
    expect((await call("POST", `${base}/${id}/updates`, { token: member.token, body: { status: "resolved", message: "x" } })).status).toBe(403);
  });

  it("keeps organisations apart", async () => {
    const { token, base } = await setup();
    const other = await createOrg();
    const theirs = await otherIncident(other.id);
    const theirMonitor = await createMonitor(other.id);
    await emailChannel(other.id, "x@example.com");

    expect((await call("GET", `${base}/${theirs}`, { token })).status).toBe(404);
    expect((await call("POST", `${base}/${theirs}/updates`, { token, body: { status: "resolved", message: "x" } })).status).toBe(404);
    expect((await call("POST", `${base}/${theirs}/updates`, { token, body: {} })).status).toBe(404);
    expect((await call("GET", `/orgs/${other.slug}/incidents`, { token })).status).toBe(404);
    expect((await call("POST", `/orgs/${other.slug}/incidents`, { token, body: { title: "Sneaky", message: "x" } })).status).toBe(404);
    expect((await call("GET", base, { token })).body.meta.total).toBe(0);

    const linked = await call("POST", base, { token, body: { title: "Sneaky", message: "x", monitor_id: theirMonitor.id } });
    expect(linked.status).toBe(422);
    expect(linked.body.errors).toHaveProperty("monitor_id");

    await call("POST", base, { token, body: { title: "Ours", message: "x" } });
    expect(services.mailer.sent).toHaveLength(0);
    expect(await count("incidents", sql`id = ${theirs} AND resolved_at IS NULL`)).toBe(1);
    expect(await count("incident_updates", sql`incident_id = ${theirs}`)).toBe(0);
  });
});

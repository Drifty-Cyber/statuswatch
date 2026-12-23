import { beforeEach, describe, expect, it } from "vitest";
import { overrideConfig } from "@/server/config";
import { T } from "@/server/db";
import { TargetGuard } from "@/server/net/target-guard";
import { jitterFor } from "@/server/monitoring/slots";
import { sql } from "@/server/sql";
import { call, count, createMonitor, db, freezeTime, getMonitor, orgWithMember, services, useDatabase } from "./helpers";

useDatabase();

let org: Awaited<ReturnType<typeof orgWithMember>>["org"];
let token: string;
let base: string;

beforeEach(async () => {
  services.resolver.map = { "api.example.com": ["93.184.215.14"], "intranet.example.com": ["10.0.0.8"] };
  ({ org, token } = await orgWithMember("admin"));
  base = `/orgs/${org.slug}/monitors`;
});

const http = { name: "API", type: "http", url: "https://api.example.com/health" };
const create = (body: unknown, defer: "run" | "drop" = "drop") => call("POST", base, { token, body, defer });
const patch = (id: number, body: unknown) => call("PATCH", `${base}/${id}`, { token, body, defer: "drop" });

describe("creating", () => {
  it("creates an HTTP monitor that is due immediately", async () => {
    freezeTime("2026-04-01T10:00:00Z");
    const res = await create({ ...http, interval_seconds: 60, timeout_seconds: 10 });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: "pending", interval_seconds: 60, method: "GET", expected_status_min: 200, expected_status_max: 299 });
    const row = await getMonitor(res.body.data.id);
    expect(row.next_check_at.toISOString()).toBe("2026-04-01T10:00:00.000Z");
    expect(row.jitter_offset_ms).toBe(jitterFor(row.id, 60));
  });

  it("runs the first check at once through the deferred work", async () => {
    const res = await create(http, "run");
    expect(services.prober.calls).toBe(1);
    expect((await getMonitor(res.body.data.id)).last_checked_at).not.toBeNull();
  });

  it("creates keyword and TCP monitors, ignoring unknown and server-owned fields", async () => {
    const keyword = await create({ name: "Home", type: "keyword", url: "https://api.example.com/", keyword: "Welcome", organization_id: 999, status: "up", is_paused: true });
    expect(keyword.status).toBe(201);
    expect(keyword.body.data).toMatchObject({ keyword_mode: "present", status: "pending", is_paused: false });
    expect((await getMonitor(keyword.body.data.id)).organization_id).toBe(org.id);

    const tcp = await create({ name: "TLS", type: "tcp", host: "api.example.com", port: 443, url: "https://ignored.example.com" });
    expect(tcp.status).toBe(201);
    expect(tcp.body.data).toMatchObject({ url: null, host: "api.example.com", port: 443 });
  });

  it.each([
    [{ interval_seconds: 10 }, "interval_seconds"],
    [{ interval_seconds: null }, "interval_seconds"],
    [{ timeout_seconds: 26 }, "timeout_seconds"],
    [{ failure_threshold: 0 }, "failure_threshold"],
    [{ recovery_threshold: 11 }, "recovery_threshold"],
    [{ expected_status_min: 300, expected_status_max: 200 }, "expected_status_max"],
    [{ expected_status_min: 300 }, "expected_status_max"],
    [{ method: "DELETE" }, "method"],
    [{ type: "ftp" }, "type"],
    [{ is_public: "yes" }, "is_public"],
    [{ name: "x".repeat(121) }, "name"],
    [{ url: ["https://api.example.com"] }, "url"],
    [{ type: "keyword" }, "keyword"],
    [{ type: "tcp" }, "host"],
  ])("rejects %j", async (override, field) => {
    const res = await create({ ...http, ...override });
    expect(res.status).toBe(422);
    expect(res.body.errors).toHaveProperty(field);
    expect(await count("monitors")).toBe(0);
  });

  it("requires the timeout to be shorter than the interval", async () => {
    // Real intervals are all above the timeout cap, so a shorter one is allowed for this test.
    overrideConfig({ allowedIntervals: [20, 60] });
    const res = await create({ ...http, interval_seconds: 20, timeout_seconds: 25 });
    expect(res.status).toBe(422);
    expect(res.body.errors).toHaveProperty("timeout_seconds");
  });

  it.each([
    [{ type: "http", url: "http://169.254.169.254/latest/meta-data/" }, "url"],
    [{ type: "http", url: "http://127.0.0.1:8000/api" }, "url"],
    [{ type: "http", url: "http://localhost/" }, "url"],
    [{ type: "http", url: "https://intranet.example.com/" }, "url"],
    [{ type: "http", url: "gopher://api.example.com/" }, "url"],
    [{ type: "keyword", url: "http://[::1]/", keyword: "x" }, "url"],
    [{ type: "tcp", host: "10.0.0.5", port: 443 }, "host"],
    [{ type: "tcp", host: "api.example.com", port: 6379 }, "host"],
  ])("rejects the internal target %j (SSRF)", async (override, field) => {
    const res = await create({ name: "x", ...override });
    expect(res.status).toBe(422);
    expect(res.body.errors).toHaveProperty(field);
  });

  it("enforces the deployment's minimum interval", async () => {
    overrideConfig({ allowedIntervals: [60] });
    expect((await create({ ...http, interval_seconds: 30 })).body.errors).toHaveProperty("interval_seconds");
    expect((await create({ ...http, interval_seconds: 60 })).status).toBe(201);
  });

  it("caps the number of monitors per organisation", async () => {
    overrideConfig({ maxMonitorsPerOrg: 1 });
    await createMonitor(org.id);
    const res = await create(http);
    expect(res.status).toBe(422);
    expect(res.body.message).toBe("Monitor limit reached for this organisation.");
  });

  it("holds the cap when many requests arrive together", async () => {
    overrideConfig({ maxMonitorsPerOrg: 3 });
    // Slow DNS, so every request is past the early count before any of them inserts.
    services.guard = new TargetGuard(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return ["93.184.215.14"];
    });
    const responses = await Promise.all(Array.from({ length: 10 }, () => create(http)));
    expect(responses.filter((r) => r.status === 201)).toHaveLength(3);
    expect(responses.filter((r) => r.status === 422)).toHaveLength(7);
    expect(await count("monitors")).toBe(3);
  });
});

describe("updating", () => {
  it("re-validates the target and leaves the row alone on refusal", async () => {
    const m = await createMonitor(org.id, { url: "https://api.example.com/" });
    const res = await patch(m.id, { url: "http://169.254.169.254/" });
    expect(res.status).toBe(422);
    expect(res.body.errors).toHaveProperty("url");
    expect((await getMonitor(m.id)).url).toBe("https://api.example.com/");
  });

  it("changes only what was sent and reschedules on a target change", async () => {
    const later = new Date("2030-01-01T00:00:00Z");
    const m = await createMonitor(org.id, { url: "https://api.example.com/", next_check_at: later, jitter_offset_ms: 5 });
    await patch(m.id, { name: "Renamed" });
    let row = await getMonitor(m.id);
    expect(row).toMatchObject({ name: "Renamed", url: "https://api.example.com/", jitter_offset_ms: 5 });
    expect(row.next_check_at).toEqual(later);

    freezeTime("2026-04-01T10:00:00Z");
    await call("PATCH", `${base}/${m.id}`, { token, body: { url: "https://api.example.com/v2" } });
    row = await getMonitor(m.id);
    expect(row.url).toBe("https://api.example.com/v2");
    expect(services.prober.calls).toBe(1);
  });

  it("recomputes the jitter when the interval changes", async () => {
    overrideConfig({ allowedIntervals: [30, 60] });
    const m = await createMonitor(org.id, { jitter_offset_ms: 59_999 });
    expect((await patch(m.id, { interval_seconds: 30 })).status).toBe(200);
    expect((await getMonitor(m.id)).jitter_offset_ms).toBe(jitterFor(m.id, 30));
  });

  it("requires and clears fields when the type changes", async () => {
    const m = await createMonitor(org.id, { type: "keyword", url: "https://api.example.com/", keyword: "Hi", keyword_mode: "absent" });

    const missing = await patch(m.id, { type: "tcp" });
    expect(missing.status).toBe(422);
    expect(missing.body.errors).toHaveProperty("host");
    expect(missing.body.errors).toHaveProperty("port");

    expect((await patch(m.id, { type: "tcp", host: "api.example.com", port: 443 })).status).toBe(200);
    expect(await getMonitor(m.id)).toMatchObject({ type: "tcp", url: null, keyword: null, keyword_mode: null, port: 443 });

    expect((await patch(m.id, { type: "http" })).body.errors).toHaveProperty("url");
    expect((await patch(m.id, { type: "keyword", url: "https://api.example.com/" })).body.errors).toHaveProperty("keyword");
    expect((await patch(m.id, { type: "http", url: "https://api.example.com/" })).status).toBe(200);
    expect(await getMonitor(m.id)).toMatchObject({ type: "http", host: null, port: null });
  });

  it("checks the status range against the stored bounds", async () => {
    const m = await createMonitor(org.id, { expected_status_min: 300, expected_status_max: 399 });
    expect((await patch(m.id, { expected_status_max: 299 })).body.errors).toHaveProperty("expected_status_max");
    expect((await patch(m.id, { expected_status_min: 400 })).body.errors).toHaveProperty("expected_status_max");
    expect((await patch(m.id, { expected_status_max: 302 })).status).toBe(200);
  });
});

describe("actions", () => {
  it("lists with 24h numbers and shows the three windows", async () => {
    const m = await createMonitor(org.id);
    await db.exec(sql`INSERT INTO ${T.check_results} (monitor_id, organization_id, checked_at, ok, response_time_ms)
      VALUES (${m.id}, ${org.id}, ${new Date(Date.now() - 60_000)}, true, 200)`);
    const list = await call("GET", base, { token });
    expect(list.body.data).toEqual([expect.objectContaining({ id: m.id, uptime_24h: 100, avg_ms_24h: 200 })]);
    const one = await call("GET", `${base}/${m.id}`, { token });
    expect(one.body.data.uptime["24h"]).toBe(100);
    expect(Object.keys(one.body.data.uptime).sort()).toEqual(["24h", "30d", "7d"]);
  });

  it("pauses (clearing every claim) and resumes", async () => {
    const m = await createMonitor(org.id, { claimed_until: new Date(), confirm_due_at: new Date(), confirm_claimed_until: new Date() });
    const paused = await call("POST", `${base}/${m.id}/pause`, { token });
    expect(paused.body.data.status).toBe("paused");
    expect(await getMonitor(m.id)).toMatchObject({ claimed_until: null, confirm_due_at: null, confirm_claimed_until: null });

    const refused = await call("POST", `${base}/${m.id}/check`, { token });
    expect(refused.status).toBe(422);
    expect(refused.body.message).toBe("Resume the monitor before running a check.");

    freezeTime("2030-01-01T00:00:00Z");
    const resumed = await call("POST", `${base}/${m.id}/resume`, { token: (await orgWithMember("admin", org)).token, defer: "drop" });
    expect(resumed.body.data.is_paused).toBe(false);
    expect((await getMonitor(m.id)).next_check_at.toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });

  it("queues a manual check and rate-limits it per monitor", async () => {
    const m = await createMonitor(org.id);
    for (let i = 0; i < 3; i++) {
      const res = await call("POST", `${base}/${m.id}/check`, { token, defer: "drop" });
      expect(res).toMatchObject({ status: 202, body: { message: "Check queued." } });
    }
    expect((await call("POST", `${base}/${m.id}/check`, { token, defer: "drop" })).status).toBe(429);
    expect(services.prober.calls).toBe(0);
  });

  it("returns a series and refuses an unknown range", async () => {
    const m = await createMonitor(org.id);
    for (const [ago, ok, ms] of [[3, true, 120], [2, false, 80]] as const) {
      await db.exec(sql`INSERT INTO ${T.check_results} (monitor_id, organization_id, checked_at, ok, response_time_ms)
        VALUES (${m.id}, ${org.id}, ${new Date(Date.now() - ago * 60_000)}, ${ok}, ${ms})`);
    }
    const res = await call("GET", `${base}/${m.id}/results`, { token, query: { range: "24h" } });
    const points = res.body.data as { checks: number; failures: number }[];
    expect(points.reduce((n, p) => n + p.checks, 0)).toBe(2);
    expect(points.reduce((n, p) => n + p.failures, 0)).toBe(1);
    for (const range of ["7d", "30d"]) expect((await call("GET", `${base}/${m.id}/results`, { token, query: { range } })).status).toBe(200);
    for (const range of ["1y", "", "24h' OR 1=1"]) {
      expect((await call("GET", `${base}/${m.id}/results`, { token, query: { range } })).status).toBe(422);
    }
  });

  it("deletes", async () => {
    const m = await createMonitor(org.id);
    expect((await call("DELETE", `${base}/${m.id}`, { token })).status).toBe(204);
    expect((await call("GET", `${base}/${m.id}`, { token })).status).toBe(404);
  });
});

describe("authorisation", () => {
  it("lets members read but not write", async () => {
    const member = (await orgWithMember("member", org)).token;
    const m = await createMonitor(org.id);
    expect((await call("GET", base, { token: member })).status).toBe(200);
    expect((await call("GET", `${base}/${m.id}`, { token: member })).status).toBe(200);
    for (const [method, path] of [["POST", ""], ["PATCH", `/${m.id}`], ["DELETE", `/${m.id}`], ["POST", `/${m.id}/pause`], ["POST", `/${m.id}/resume`], ["POST", `/${m.id}/check`]]) {
      expect((await call(method, base + path, { token: member, body: http })).status).toBe(403);
    }
    expect((await call("GET", base)).status).toBe(401);
    expect(await count("monitors")).toBe(1);
  });

  it("answers 404 for another organisation's monitor and leaves it unchanged", async () => {
    const other = await orgWithMember("owner");
    const theirs = await createMonitor(other.org.id, { name: "Theirs" });
    const before = await getMonitor(theirs.id);
    for (const [method, path] of [["GET", ""], ["PATCH", ""], ["DELETE", ""], ["GET", "/results"], ["POST", "/pause"], ["POST", "/resume"], ["POST", "/check"]]) {
      const res = await call(method, `${base}/${theirs.id}${path}`, { token, body: { name: "pwned" } });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(await getMonitor(theirs.id)).toEqual(before);
    expect((await call("GET", base, { token })).body.data).toEqual([]);
    expect((await call("GET", `/orgs/${other.org.slug}/monitors`, { token })).status).toBe(404);
    expect(services.prober.calls).toBe(0);
  });
});

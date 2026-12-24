import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliverDueAlerts, enqueueAlerts, type AlertEvent } from "@/server/alerts/outbox";
import { isSlackWebhook, openConfig, sealConfig, sendAlert, sendTest, type ChannelConfig } from "@/server/alerts/sender";
import { overrideConfig } from "@/server/config";
import { T } from "@/server/db";
import { log } from "@/server/log";
import { sql } from "@/server/sql";
import { TenantDb } from "@/server/tenancy";
import { call, count, createOrg, db, freezeTime, orgWithMember, services, useDatabase, type TestOrg } from "./helpers";

vi.mock("@/server/log", async (original) => ({ ...(await original<object>()), log: vi.fn() }));

useDatabase();
beforeEach(() => void vi.mocked(log).mockClear());

const SLACK_URL = "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX";
const NOW = "2026-03-05T14:15:00.000Z";
const later = (seconds: number) => void vi.setSystemTime(new Date(Date.now() + seconds * 1000));

async function channel(org: TestOrg, type: "email" | "slack", value: ChannelConfig, enabled = true) {
  const [row] = await db.query<{ id: number }>(sql`INSERT INTO ${T.alert_channels} (organization_id, type, name, config, enabled)
    VALUES (${org.id}, ${type}, ${type}, ${sealConfig(value, org.id)}, ${enabled}) RETURNING id`);
  return row.id;
}

async function incident(org: TestOrg, title = "API <b>down</b> & out") {
  const [row] = await db.query<{ id: number }>(sql`INSERT INTO ${T.incidents} (organization_id, title, status, impact, source, started_at)
    VALUES (${org.id}, ${title}, 'investigating', 'major', 'manual', ${new Date()}) RETURNING id`);
  return row.id;
}

const notify = (org: TestOrg, incidentId: number, event: AlertEvent = "opened") => enqueueAlerts(new TenantDb(db, org.id), incidentId, event, new Date());

type Delivery = { status: string; attempts: number; last_error: string | null; claimed_until: Date | null; next_attempt_at: Date; sent_at: Date | null };
const deliveries = () => db.query<Delivery>(sql`SELECT * FROM ${T.alert_deliveries} ORDER BY id`);

function slackHttp(respond: () => Response = () => new Response("ok")) {
  overrideConfig({ alerts: { slackDriver: "http" } });
  const calls: { url: string; init: RequestInit }[] = [];
  services.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as typeof fetch;
  return calls;
}

async function setup() {
  freezeTime(NOW);
  const org = await createOrg({ name: "Acme <&>" });
  return { org, id: await incident(org) };
}

describe("outbox", () => {
  it("delivers each event to each channel exactly once", async () => {
    const { org, id } = await setup();
    await channel(org, "email", { email: "ops@example.com" });
    await channel(org, "email", { email: "off@example.com" }, false);

    expect(await notify(org, id)).toBe(1);
    expect(await notify(org, id)).toBe(0);
    expect(await deliverDueAlerts(services)).toEqual({ sent: 1, retried: 0, failed: 0, skipped: 0, postponed: 0 });
    expect(await deliverDueAlerts(services)).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0, postponed: 0 });
    expect(services.mailer.sent).toEqual([
      {
        to: "ops@example.com",
        subject: "[DOWN] API <b>down</b> & out",
        text: `Acme <&>: API <b>down</b> & out\n\nStatuswatch confirmed this monitor is down at Thu, Mar 5, 2026 2:15 PM UTC.\n\nDetails: https://statuswatch.test/app/${org.slug}/incidents/${id}\n`,
      },
    ]);
    expect((await deliveries())[0]).toMatchObject({ status: "sent", attempts: 1, last_error: null, claimed_until: null });
  });

  it("retries and then succeeds", async () => {
    const { org, id } = await setup();
    await channel(org, "email", { email: "ops@example.com" });
    await notify(org, id);
    services.mailer.failures = 1;

    expect(await deliverDueAlerts(services)).toMatchObject({ retried: 1, sent: 0 });
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: "pending", attempts: 1, last_error: "Error", claimed_until: null });
    expect(row.next_attempt_at.getTime()).toBe(Date.parse(NOW) + 10_000);
    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 0 });

    later(10);
    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 1 });
    expect((await deliveries())[0]).toMatchObject({ status: "sent", attempts: 2, last_error: null });
  });

  it("gives up after three failures and never sends a fourth time", async () => {
    const { org, id } = await setup();
    await channel(org, "slack", { webhook_url: SLACK_URL });
    await notify(org, id);
    const calls = slackHttp(() => new Response("nope", { status: 500 }));

    for (let i = 0; i < 5; i++) {
      await deliverDueAlerts(services);
      later(120);
    }
    expect(calls).toHaveLength(3);
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: "failed", attempts: 3, last_error: "Slack returned HTTP 500." });
  });

  it("sends each alert once when two dispatchers run together", async () => {
    const { org, id } = await setup();
    for (let i = 0; i < 12; i++) await channel(org, "email", { email: `ops${i}@example.com` });
    await notify(org, id);

    const [a, b] = await Promise.all([deliverDueAlerts(services), deliverDueAlerts(services)]);
    expect(a.sent + b.sent).toBe(12);
    expect(new Set(services.mailer.sent.map((m) => m.to)).size).toBe(12);
    expect(services.mailer.sent).toHaveLength(12);
  });

  it("recovers a lease left by a crashed sender, and fails it when no attempts remain", async () => {
    const { org, id } = await setup();
    await channel(org, "email", { email: "ops@example.com" });
    await notify(org, id);
    await db.exec(sql`UPDATE ${T.alert_deliveries} SET attempts = 1, claimed_until = ${new Date(Date.now() + 60_000)}`);

    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 0 });
    later(61);
    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 1 });

    await notify(org, id, "resolved");
    await db.exec(sql`UPDATE ${T.alert_deliveries} SET attempts = 3, claimed_until = ${new Date(Date.now() + 60_000)} WHERE status = 'pending'`);
    expect(await deliverDueAlerts(services)).toMatchObject({ failed: 0 });
    later(61);
    expect(await deliverDueAlerts(services)).toMatchObject({ failed: 1, sent: 0 });
    expect(services.mailer.sent).toHaveLength(1);
  });

  it("does not let a stale sender overwrite a newer attempt", async () => {
    const { org, id } = await setup();
    await channel(org, "email", { email: "ops@example.com" });
    await notify(org, id);
    services.mailer.send = async () => {
      // Another instance takes the row over while this send is still running.
      await db.exec(sql`UPDATE ${T.alert_deliveries} SET attempts = 2`);
      throw new Error("late failure");
    };
    expect(await deliverDueAlerts(services, { limit: 1 })).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0, postponed: 0 });
    expect((await deliveries())[0]).toMatchObject({ status: "pending", attempts: 2, last_error: null });
  });

  it("skips a channel disabled after the alert was queued", async () => {
    const { org, id } = await setup();
    const channelId = await channel(org, "email", { email: "ops@example.com" });
    await notify(org, id);
    await db.exec(sql`UPDATE ${T.alert_channels} SET enabled = false WHERE id = ${channelId}`);
    expect(await deliverDueAlerts(services)).toMatchObject({ skipped: 1 });
    expect(services.mailer.sent).toHaveLength(0);
  });

  it("keeps going past a broken row and stores no secrets in the error", async () => {
    const { org, id } = await setup();
    const broken = await channel(org, "email", { email: "a@example.com" });
    await channel(org, "email", { email: "b@example.com" });
    const elsewhere = await createOrg();
    // A ciphertext sealed for another organisation must not decrypt here.
    await db.exec(sql`UPDATE ${T.alert_channels} SET config = ${sealConfig({ email: "stolen@example.com" }, elsewhere.id)} WHERE id = ${broken}`);
    await notify(org, id);

    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 1, retried: 1 });
    expect(services.mailer.sent.map((m) => m.to)).toEqual(["b@example.com"]);
    expect((await deliveries())[0].last_error).not.toContain("@");
  });

  it("honours the limit and does not start after the deadline", async () => {
    const { org, id } = await setup();
    for (let i = 0; i < 7; i++) await channel(org, "email", { email: `o${i}@example.com` });
    await notify(org, id);

    expect(await deliverDueAlerts(services, { stopStartingAt: Date.now() })).toMatchObject({ sent: 0 });
    expect(await deliverDueAlerts(services, { limit: 6 })).toMatchObject({ sent: 6 });
    expect(await count("alert_deliveries", sql`status = 'pending' AND attempts = 0`)).toBe(1);
  });

  it("sends another organisation's outage before the rest of a flood", async () => {
    const { org } = await setup();
    for (let i = 0; i < 10; i++) await channel(org, "email", { email: `flood${i}@example.com` });
    for (let i = 0; i < 6; i++) await notify(org, await incident(org, `Noise ${i}`));
    later(5);
    const other = await createOrg();
    await channel(other, "email", { email: "victim@example.com" });
    await notify(other, await incident(other, "Shop is down"));

    await deliverDueAlerts(services, { limit: 5 });
    expect(services.mailer.sent.map((m) => m.to)).toContain("victim@example.com");
  });

  it("caps what one organisation sends in an hour, without losing the rest", async () => {
    overrideConfig({ alerts: { maxPerOrgHour: 3 } });
    const { org, id } = await setup();
    for (let i = 0; i < 5; i++) await channel(org, "email", { email: `o${i}@example.com` });
    await notify(org, id);
    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 3, postponed: 2 });
    expect(await count("alert_deliveries", sql`status = 'pending' AND attempts = 0`)).toBe(2);
    later(3601);
    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 2, postponed: 0 });
  });

  it("drops alerts that are a day old", async () => {
    const { org, id } = await setup();
    await channel(org, "email", { email: "ops@example.com" });
    await notify(org, id);
    await db.exec(sql`UPDATE ${T.alert_deliveries} SET created_at = ${new Date(Date.now() - 25 * 3_600_000)}`);
    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 0, failed: 1 });
  });

  it("limits manual incidents per organisation, since each one alerts every channel", async () => {
    const owner = await orgWithMember("owner");
    const admin = await orgWithMember("admin", owner.org);
    const post = (token: string) => call("POST", `/orgs/${owner.org.slug}/incidents`, { token, body: { title: "Noise", message: "x" } });
    for (let i = 0; i < 20; i++) expect((await post(i % 2 ? owner.token : admin.token)).status).toBe(201);
    expect((await post(owner.token)).status).toBe(429);
  });

  it("releases rows it claimed but did not start", async () => {
    const { org, id } = await setup();
    await channel(org, "email", { email: "ops@example.com" });
    await notify(org, id);
    const deadline = Date.now() + 5000;
    const real = services.db;
    services.db = {
      exec: (q) => real.exec(q),
      tx: (fn) => real.tx(fn),
      query: async <R,>(q: Parameters<typeof real.query>[0]) => {
        const rows = await real.query<R>(q);
        if (q.strings.join("").includes("SKIP LOCKED")) later(10); // The deadline passes right after the claim.
        return rows;
      },
    };

    expect(await deliverDueAlerts(services, { stopStartingAt: deadline })).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0, postponed: 0 });
    expect((await deliveries())[0]).toMatchObject({ status: "pending", attempts: 0, claimed_until: null });
    expect(services.mailer.sent).toHaveLength(0);
  });
});

describe("Slack", () => {
  it("logs instead of posting by default, without the webhook URL", async () => {
    const { org, id } = await setup();
    await channel(org, "slack", { webhook_url: SLACK_URL });
    await notify(org, id);

    expect(await deliverDueAlerts(services)).toMatchObject({ sent: 1 });
    const logged = vi.mocked(log).mock.calls.find((c) => c[1] === "Slack alert (log driver)");
    expect(JSON.stringify(logged)).not.toContain("hooks.slack.com");
    expect(logged?.[2]).toEqual({ payload: { text: ":red_circle: [Acme &lt;&amp;&gt;] API &lt;b&gt;down&lt;/b&gt; &amp; out" } });
  });

  it("posts to Slack without following redirects", async () => {
    const { org, id } = await setup();
    await channel(org, "slack", { webhook_url: SLACK_URL });
    await notify(org, id, "resolved");
    await notify(org, id, "flapping");
    const calls = slackHttp();

    await deliverDueAlerts(services);
    expect(calls.map((c) => c.url)).toEqual([SLACK_URL, SLACK_URL]);
    expect(calls[0].init).toMatchObject({ method: "POST", redirect: "error" });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    const texts = calls.map((c) => (JSON.parse(c.init.body as string) as { text: string }).text).sort();
    expect(texts[0]).toMatch(/^:large_green_circle: .*Resolved: API/);
    expect(texts[1]).toMatch(/^:warning: .*Flapping: .*Alerts paused until it is stable\.$/);
  });

  it("treats a redirect or other non-2xx answer as a failure", async () => {
    const { org } = await setup();
    const stored = { type: "slack" as const, config: sealConfig({ webhook_url: SLACK_URL }, org.id) };
    const calls = slackHttp(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
    await expect(sendTest(services, stored, org)).rejects.toThrow("Slack returned HTTP 302.");
    expect(calls).toHaveLength(1);
  });

  it("re-checks the host on every send", async () => {
    const { org } = await setup();
    const calls = slackHttp();
    const stored = { type: "slack" as const, config: sealConfig({ webhook_url: "https://evil.example/services/T000/B000/XXXX" }, org.id) };
    await expect(sendAlert(services, stored, { id: 1, title: "x", started_at: new Date(), resolved_at: null }, "opened", org)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("accepts only Slack webhook URLs", () => {
    expect(isSlackWebhook(SLACK_URL)).toBe(true);
    for (const url of [
      "http://169.254.169.254/latest/meta-data",
      "https://hooks.slack.com.evil.example/services/T000/B000/XXXX",
      "https://evil.example/hooks.slack.com/services/T000/B000/XXXX",
      "https://hooks.slack.com@evil.example/services/T000/B000/XXXX",
      "http://hooks.slack.com/services/T000/B000/XXXXXXXXXX",
      "https://hooks.slack.com:8443/services/T000/B000/XXXXXXXXXX",
      "https://hooks.slack.com/services/../../admin",
      "https://hooks.slack.com/services/T000//B000/XXXXXXXXXX",
      "https://hooks.slack.com/services/T000/B000/XXXXXXXXXX?x=1",
      `${SLACK_URL}\n`,
    ]) {
      expect(isSlackWebhook(url), url).toBe(false);
    }
  });
});

describe("alert channel API", () => {
  async function api() {
    const admin = await orgWithMember("admin");
    return { ...admin, base: `/orgs/${admin.org.slug}/alert-channels` };
  }

  it("encrypts webhook URLs at rest and never returns them", async () => {
    const { org, token, base } = await api();
    const created = await call("POST", base, { token, body: { type: "slack", name: "Team", webhook_url: SLACK_URL } });
    expect(created.status).toBe(201);
    expect(created.body.data).toEqual({ id: created.body.data.id, type: "slack", name: "Team", enabled: true, target: "https://hooks.slack.com/services/****" });

    const [row] = await db.query<{ config: string }>(sql`SELECT config FROM ${T.alert_channels}`);
    expect(row.config).not.toContain("hooks.slack.com");
    expect(openConfig(row.config, org.id)).toEqual({ webhook_url: SLACK_URL });
    expect(() => openConfig(row.config, org.id + 1)).toThrow();
    expect(JSON.stringify((await call("GET", base, { token })).body)).not.toContain("XXXXXXXXXXXXXXXX");
  });

  it("validates input and keeps the type fixed", async () => {
    const { token, base } = await api();
    for (const webhook_url of ["https://hooks.slack.com.evil.example/services/T000/B000/XXXX", "http://169.254.169.254/", undefined]) {
      const bad = await call("POST", base, { token, body: { type: "slack", name: "x", webhook_url } });
      expect(bad.status).toBe(422);
      expect(bad.body.errors).toHaveProperty("webhook_url");
    }
    expect((await call("POST", base, { token, body: { type: "sms", name: "x" } })).body.errors).toHaveProperty("type");
    expect((await call("POST", base, { token, body: { type: "email", name: "x", email: "a@b.com,c@d.com" } })).body.errors).toHaveProperty("email");

    const id = (await call("POST", base, { token, body: { type: "email", name: "Ops", email: " Ops@Example.com " } })).body.data.id;
    const renamed = await call("PATCH", `${base}/${id}`, { token, body: { name: "On call", enabled: false, type: "slack" } });
    expect(renamed.body.data).toEqual({ id, type: "email", name: "On call", enabled: false, target: "ops@example.com" });
    expect((await call("PATCH", `${base}/${id}`, { token, body: { webhook_url: SLACK_URL } })).body.errors).toHaveProperty("email");
    expect((await call("PATCH", `${base}/${id}`, { token, body: { email: "new@example.com" } })).body.data.target).toBe("new@example.com");
    expect((await call("DELETE", `${base}/${id}`, { token })).status).toBe(204);
    expect(await count("alert_channels")).toBe(0);
  });

  it("holds the channel limit under concurrent requests", async () => {
    const { org, token, base } = await api();
    for (let i = 0; i < 19; i++) await channel(org, "email", { email: `o${i}@example.com` });

    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) => call("POST", base, { token, body: { type: "email", name: "x", email: `n${i}@example.com` } })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 422, 422, 422]);
    expect(results.find((r) => r.status === 422)?.body.message).toBe("Alert channel limit reached.");
    expect(await count("alert_channels")).toBe(20);
  });

  it("sends a test alert, rate-limits it and hides error details", async () => {
    const { org, token, base } = await api();
    const id = await channel(org, "email", { email: "ops@example.com" });

    expect((await call("POST", `${base}/${id}/test`, { token })).body).toEqual({ message: "Test alert sent." });
    expect(services.mailer.sent[0]).toMatchObject({ to: "ops@example.com", subject: "[TEST] Statuswatch alert channel" });
    services.mailer.failures = 1;
    const failed = await call("POST", `${base}/${id}/test`, { token });
    expect(failed.status).toBe(502);
    expect(failed.body).toEqual({ message: "The test alert could not be delivered." });
    await call("POST", `${base}/${id}/test`, { token });
    expect((await call("POST", `${base}/${id}/test`, { token })).status).toBe(429);
  });

  it("lets members read but not write", async () => {
    const { org, base } = await api();
    const id = await channel(org, "email", { email: "ops@example.com" });
    const { token } = await orgWithMember("member", org);

    expect((await call("GET", base, { token })).status).toBe(200);
    expect((await call("POST", base, { token, body: { type: "email", name: "x", email: "a@example.com" } })).status).toBe(403);
    expect((await call("PATCH", `${base}/${id}`, { token, body: { name: "x" } })).status).toBe(403);
    expect((await call("DELETE", `${base}/${id}`, { token })).status).toBe(403);
    expect((await call("POST", `${base}/${id}/test`, { token })).status).toBe(403);
    expect(services.mailer.sent).toHaveLength(0);
  });

  it("keeps organisations apart", async () => {
    const { token, base } = await api();
    const other = await createOrg();
    const theirs = await channel(other, "email", { email: "x@example.com" });

    expect((await call("PATCH", `${base}/${theirs}`, { token, body: { name: "pwned" } })).status).toBe(404);
    expect((await call("DELETE", `${base}/${theirs}`, { token })).status).toBe(404);
    expect((await call("POST", `${base}/${theirs}/test`, { token })).status).toBe(404);
    expect((await call("GET", `/orgs/${other.slug}/alert-channels`, { token })).status).toBe(404);
    expect((await call("GET", base, { token })).body.data).toEqual([]);
    expect(await count("alert_channels", sql`id = ${theirs} AND name = 'email' AND enabled`)).toBe(1);
    expect(services.mailer.sent).toHaveLength(0);
  });
});

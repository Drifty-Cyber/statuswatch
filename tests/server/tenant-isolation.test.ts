import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { T } from "@/server/db";
import { join, sql } from "@/server/sql";
import { MissingTenantScope, TenantDb } from "@/server/tenancy";
import { call, count, createMonitor, createOrg, db, orgWithMember, services, useDatabase } from "./helpers";

useDatabase();

type Member = Awaited<ReturnType<typeof orgWithMember>>;
let a: Member;
let b: Member;
let bMonitor: number;

beforeEach(async () => {
  a = await orgWithMember("owner");
  b = await orgWithMember("owner");
  bMonitor = (await createMonitor(b.org.id, { name: "B secret" })).id;
});

const code = (value: string) => expect.objectContaining({ code: value });

describe("through the API", () => {
  it("hides organisations the user is not a member of", async () => {
    for (const path of [`/orgs/${b.org.slug}`, `/orgs/${b.org.slug}/monitors`, "/orgs/does-not-exist"]) {
      expect((await call("GET", path, { token: a.token })).status).toBe(404);
    }
  });

  it("answers the same for another organisation and an unknown one", async () => {
    const other = await call("GET", `/orgs/${b.org.slug}`, { token: a.token });
    const unknown = await call("GET", "/orgs/does-not-exist", { token: a.token });

    expect(other).toEqual(unknown);
  });

  it.each([
    ["GET", ""], ["PATCH", ""], ["DELETE", ""], ["GET", "/results"],
    ["POST", "/pause"], ["POST", "/resume"], ["POST", "/check"],
  ])("returns 404 for another organisation's monitor on %s monitors/:id%s", async (method, suffix) => {
    const response = await call(method, `/orgs/${a.org.slug}/monitors/${bMonitor}${suffix}`, {
      token: a.token,
      body: { name: "hijack", url: "https://example.com" },
    });

    expect(response.status).toBe(404);
  });

  it("lists only the current organisation's monitors", async () => {
    await createMonitor(a.org.id, { name: "A visible" });

    const response = await call("GET", `/orgs/${a.org.slug}/monitors`, { token: a.token });

    expect(response.status).toBe(200);
    expect(response.body.data.map((m: { name: string }) => m.name)).toEqual(["A visible"]);
  });

  it("leaves the other organisation's data untouched after attempts", async () => {
    await call("DELETE", `/orgs/${a.org.slug}/monitors/${bMonitor}`, { token: a.token });
    await call("PATCH", `/orgs/${a.org.slug}/monitors/${bMonitor}`, { token: a.token, body: { name: "hijack" } });

    expect(await count("monitors", sql`id = ${bMonitor} AND name = 'B secret' AND organization_id = ${b.org.id}`)).toBe(1);
  });

  it("cannot touch members or invitations of another organisation", async () => {
    const patch = await call("PATCH", `/orgs/${a.org.slug}/members/${b.membershipId}`, { token: a.token, body: { role: "member" } });
    expect(patch.status).toBe(404);
    expect((await call("DELETE", `/orgs/${a.org.slug}/members/${b.membershipId}`, { token: a.token })).status).toBe(404);

    const [invitation] = await db.query<{ id: number }>(sql`
      INSERT INTO ${T.invitations} (organization_id, email, role, token_hash, expires_at)
      VALUES (${b.org.id}, 'x@example.com', 'member', ${"0".repeat(64)}, ${new Date(Date.now() + 86_400_000)}) RETURNING id`);
    expect((await call("DELETE", `/orgs/${a.org.slug}/invitations/${invitation.id}`, { token: a.token })).status).toBe(404);

    const list = await call("GET", `/orgs/${a.org.slug}/members`, { token: a.token });
    expect(list.body.data.members).toHaveLength(1);
    expect(list.body.data.invitations).toHaveLength(0);
    expect(await count("invitations")).toBe(1);
    expect(await count("memberships", sql`id = ${b.membershipId} AND role = 'owner'`)).toBe(1);
    expect((await call("GET", "/me", { token: b.token })).status).toBe(200);
  });
});

describe("TenantDb", () => {
  const tenantA = () => new TenantDb(services.db, a.org.id);

  it("fails loudly when tenant data is queried without a scope", async () => {
    await expect(tenantA().query(sql`SELECT * FROM ${T.monitors}`)).rejects.toThrow(MissingTenantScope);
    await expect(tenantA().exec(sql`DELETE FROM ${T.monitors}`)).rejects.toThrow(MissingTenantScope);
    expect(await count("monitors")).toBe(1);
  });

  it("does not accept a plain number in place of the scope", async () => {
    await expect(tenantA().query(sql`SELECT * FROM ${T.monitors} WHERE organization_id = ${a.org.id}`)).rejects.toThrow(MissingTenantScope);
  });

  it("refuses another organisation's scope, also when nested or mixed", async () => {
    const other = new TenantDb(services.db, b.org.id).org;

    await expect(tenantA().query(sql`SELECT * FROM ${T.monitors} WHERE organization_id = ${other}`)).rejects.toThrow(MissingTenantScope);
    const parts = join([sql`organization_id = ${tenantA().org}`, sql`organization_id = ${other}`], " OR ");
    await expect(tenantA().query(sql`SELECT * FROM ${T.monitors} WHERE ${parts}`)).rejects.toThrow(MissingTenantScope);
  });

  it("refuses to create a row for another organisation", async () => {
    const other = new TenantDb(services.db, b.org.id).org;

    await expect(
      tenantA().exec(sql`INSERT INTO ${T.monitors} (organization_id, name, type, url) VALUES (${other}, 'x', 'http', 'https://example.com/')`),
    ).rejects.toThrow(MissingTenantScope);
    expect(await count("monitors", sql`organization_id = ${b.org.id}`)).toBe(1);
  });

  it("stays scoped inside a transaction", async () => {
    await expect(tenantA().tx((tx) => tx.query(sql`SELECT * FROM ${T.monitors}`))).rejects.toThrow(MissingTenantScope);
  });
});

describe("in the database", () => {
  it("refuses to move a row to another organisation", async () => {
    await expect(db.exec(sql`UPDATE ${T.monitors} SET organization_id = ${a.org.id} WHERE id = ${bMonitor}`)).rejects.toThrow(
      "A record cannot be moved to another organisation.",
    );
    await expect(db.exec(sql`UPDATE ${T.memberships} SET organization_id = ${a.org.id} WHERE id = ${b.membershipId}`)).rejects.toEqual(code("23000"));
  });

  it("guards every table that has an organisation with the trigger and row-level security", async () => {
    const rows = await db.query<{ name: string; guarded: boolean }>(sql`
      SELECT c.relname AS name,
             EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'forbid_organization_change') AS guarded
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute col ON col.attrelid = c.oid AND col.attname = 'organization_id'
      WHERE n.nspname = ${process.env.TEST_SCHEMA ?? "statuswatch_test"} AND c.relkind = 'r'`);

    expect(rows.length).toBeGreaterThanOrEqual(12);
    expect(rows.filter((r) => !r.guarded)).toEqual([]);
  });

  it("refuses a check result, incident or state change for another organisation's monitor", async () => {
    const now = new Date();

    await expect(
      db.exec(sql`INSERT INTO ${T.check_results} (monitor_id, organization_id, checked_at, ok) VALUES (${bMonitor}, ${a.org.id}, ${now}, true)`),
    ).rejects.toEqual(code("23503"));
    await expect(
      db.exec(sql`
        INSERT INTO ${T.incidents} (organization_id, monitor_id, title, status, impact, source, started_at)
        VALUES (${a.org.id}, ${bMonitor}, 'x', 'investigating', 'major', 'manual', ${now})`),
    ).rejects.toEqual(code("23503"));
    await expect(
      db.exec(sql`
        INSERT INTO ${T.state_changes} (monitor_id, organization_id, from_status, to_status, changed_at)
        VALUES (${bMonitor}, ${a.org.id}, 'up', 'down', ${now})`),
    ).rejects.toEqual(code("23503"));
  });

  it("refuses to link another organisation's monitor to a maintenance window", async () => {
    const org = await createOrg();
    const [window] = await db.query<{ id: number }>(sql`
      INSERT INTO ${T.maintenance_windows} (organization_id, title, starts_at, ends_at)
      VALUES (${org.id}, 'x', ${new Date(0)}, ${new Date(1000)}) RETURNING id`);

    for (const orgId of [org.id, b.org.id]) {
      await expect(
        db.exec(sql`INSERT INTO ${T.maintenance_window_monitors} (maintenance_window_id, monitor_id, organization_id) VALUES (${window.id}, ${bMonitor}, ${orgId})`),
      ).rejects.toEqual(code("23503"));
    }
  });
});

describe("static checks", () => {
  const src = fileURLToPath(new URL("../../src", import.meta.url));
  const files = (dir: string) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .map((f) => ({ name: f.replaceAll("\\", "/"), text: readFileSync(path.join(dir, f), "utf8") }));
  // Also catches destructuring, such as `const { db } = ctx.services`.
  const UNSCOPED = /services\s*\??\.\s*db\b|services\s*\[|\bgetDb\b|\{[^{}]*\bdb\b[^{}]*\}\s*=\s*(ctx\.)?services\b|\bservices\s*:\s*\{/;

  it("keeps cross-tenant database access out of tenant handlers", () => {
    const handlers = files(path.join(src, "server", "handlers")).filter((f) => !["auth.ts", "status-page.ts"].includes(f.name));

    expect(handlers.length).toBeGreaterThanOrEqual(7);
    expect(handlers.filter((f) => UNSCOPED.test(f.text)).map((f) => f.name)).toEqual([]);
  });

  it("never imports server code into client components", () => {
    const client = files(src).filter((f) => /^\s*["']use client["']/m.test(f.text));

    expect(client.length).toBeGreaterThan(0);
    expect(client.filter((f) => /["'](@\/server|(\.\.?\/)+(src\/)?server)(\/|["'])/.test(f.text)).map((f) => f.name)).toEqual([]);
  });
});

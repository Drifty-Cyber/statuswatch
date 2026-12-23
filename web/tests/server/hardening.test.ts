import { describe, expect, it } from "vitest";
import type { Role } from "@/lib/types";
import { handleApi } from "@/server/api";
import { sha256 } from "@/server/crypto";
import { T, type Db } from "@/server/db";
import { toResponse } from "@/server/respond";
import { routes } from "@/server/routes";
import { sql } from "@/server/sql";
import { call, count, createMonitor, db, orgWithMember, services, useDatabase } from "./helpers";

useDatabase();

const tenantRoutes = routes.flatMap((r) => (r.access === "tenant" ? [r] : []));
const pathFor = (pattern: string, slug: string) => pattern.replace(":organization", slug).replace(/:[a-z]+/g, "1");
const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };

describe("response headers and error hygiene", () => {
  it.each(["/me", "/status/unknown-org", "/does-not-exist"])("sends strict security headers on API responses to %s", async (path) => {
    const { headers } = toResponse(await handleApi({ method: "GET", path, ip: "198.51.100.7" }, services));

    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("referrer-policy")).toBe("no-referrer");
    expect(headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it("does not leak exception details", async () => {
    const boom = async (): Promise<never> => {
      throw new Error("db password is hunter2");
    };
    const broken: Db = { query: boom, exec: boom, tx: boom };

    const response = await handleApi({ method: "GET", path: "/me", token: "a".repeat(64), ip: "198.51.100.7" }, { ...services, db: broken });

    expect(response).toEqual({ status: 500, body: { message: "Server Error" } });
  });

  it("answers 404 and 405 without running anything", async () => {
    expect((await call("GET", "/does-not-exist")).status).toBe(404);
    expect((await call("GET", "/me/")).status).toBe(404);
    const wrong = await call("DELETE", "/me");
    expect(wrong.status).toBe(405);
    expect(wrong.headers?.Allow).toBe("GET");
  });

  it.each([[null], [[1, 2]], ["text"], [42], [JSON.parse('{"__proto__":{"email":"a@example.com"},"constructor":{"prototype":{"x":1}}}')]])(
    "treats the hostile body %j as having no fields",
    async (body) => {
      const response = await call("POST", "/auth/register", { body });

      expect(response.status).toBe(422);
      expect(Object.keys(response.body.errors)).toHaveLength(4);
      expect(({} as Record<string, unknown>).x).toBeUndefined();
    },
  );
});

describe("every organisation route", () => {
  it("is found by the sweep", () => {
    expect(tenantRoutes.length).toBeGreaterThan(25);
    expect(routes.filter((r) => r.pattern.startsWith("/orgs") && r.access !== "tenant")).toEqual([]);
  });

  it("requires authentication", async () => {
    const { org } = await orgWithMember();

    for (const route of tenantRoutes) {
      const response = await call(route.method, pathFor(route.pattern, org.slug));
      expect(response.status, `${route.method} ${route.pattern}`).toBe(401);
    }
  });

  it("hides the organisation from outsiders, like an unknown one", async () => {
    const { org } = await orgWithMember();
    const outsider = await orgWithMember();

    for (const route of tenantRoutes) {
      for (const slug of [org.slug, "no-such-org"]) {
        const response = await call(route.method, pathFor(route.pattern, slug), { token: outsider.token });
        expect(response.status, `${route.method} ${route.pattern} ${slug}`).toBe(404);
        expect(response.body.message).toBe("Not Found");
      }
    }
  });

  it.each(["member", "admin"] as const)("refuses the role %s wherever a higher one is declared", async (role) => {
    const { token, org } = await orgWithMember(role);
    const above = tenantRoutes.filter((r) => RANK[r.role] > RANK[role]);
    expect(above.length).toBeGreaterThan(0);

    for (const route of above) {
      const response = await call(route.method, pathFor(route.pattern, org.slug), { token });
      expect(response.status, `${route.method} ${route.pattern}`).toBe(403);
    }
  });

  it("requires the owner role for team changes", () => {
    const writes = tenantRoutes.filter((r) => r.method !== "GET");

    expect(writes.filter((r) => r.role === "member")).toEqual([]);
    expect(writes.filter((r) => /\/(members|invitations)/.test(r.pattern)).every((r) => r.role === "owner")).toBe(true);
  });
});

describe("rate limits", () => {
  it("limits registration per IP", async () => {
    for (let i = 0; i < 10; i++) expect((await call("POST", "/auth/register", { body: { name: "x" } })).status).toBe(422);

    expect((await call("POST", "/auth/register", { body: { name: "x" } })).status).toBe(429);
    expect((await call("POST", "/auth/register", { body: { name: "x" }, ip: "203.0.113.50" })).status).toBe(422);
  });

  it("limits invitations per owner", async () => {
    const { org, token } = await orgWithMember("owner");
    const invite = (email: string) => call("POST", `/orgs/${org.slug}/invitations`, { token, body: { email, role: "member" } });

    for (let i = 0; i < 30; i++) expect((await invite(`invitee${i}@example.com`)).status).toBe(201);

    expect((await invite("one-more@example.com")).status).toBe(429);
    expect(await count("invitations")).toBe(30);
  });

  it("limits tenant writes per user", async () => {
    const { org, token } = await orgWithMember("admin");
    const write = () => call("PATCH", `/orgs/${org.slug}`, { token, body: {} });

    for (let i = 0; i < 60; i++) expect((await write()).status).toBe(200);

    expect((await write()).status).toBe(429);
  });

  it("limits manual checks per monitor and per user", async () => {
    const { org, token } = await orgWithMember("admin");
    const monitors = [];
    for (let i = 0; i < 7; i++) monitors.push(await createMonitor(org.id));
    const check = async (id: number) => (await call("POST", `/orgs/${org.slug}/monitors/${id}/check`, { token, defer: "drop" })).status;

    const codes: number[] = [];
    for (const monitor of monitors) for (let i = 0; i < 3; i++) codes.push(await check(monitor.id));

    expect(codes.filter((c) => c !== 429)).toHaveLength(20);
    expect(codes.at(-1)).toBe(429);
  });

  it("does not let an outsider use up a monitor's manual checks", async () => {
    const owner = await orgWithMember("admin");
    const outsider = await orgWithMember("admin");
    const monitor = await createMonitor(owner.org.id);
    for (let i = 0; i < 5; i++) await call("POST", `/orgs/${outsider.org.slug}/monitors/${monitor.id}/check`, { token: outsider.token, defer: "drop" });

    const response = await call("POST", `/orgs/${owner.org.slug}/monitors/${monitor.id}/check`, { token: owner.token, defer: "drop" });

    expect(response.status).not.toBe(429);
  });

  it("applies the general limit per user", async () => {
    const { token } = await orgWithMember();

    for (let i = 0; i < 240; i++) expect((await call("GET", "/me", { token })).status).toBe(200);

    expect((await call("GET", "/me", { token, ip: "203.0.113.77" })).status).toBe(429);
  });

  it("limits token guessing per IP without locking out valid users", async () => {
    const { token } = await orgWithMember();
    for (let i = 0; i < 240; i++) expect((await call("GET", "/me", { token: "a".repeat(64) })).status).toBe(401);

    expect((await call("GET", "/me", { token: "b".repeat(64) })).status).toBe(429);
    expect((await call("GET", "/me", { token })).status).toBe(200);
  });
});

it("stores invitation tokens only as hashes", async () => {
  const { org, token } = await orgWithMember("owner");

  const { body } = await call("POST", `/orgs/${org.slug}/invitations`, { token, body: { email: "new@example.com", role: "member" } });
  const invitation = String(body.data.link).split("token=")[1];

  expect(invitation.length).toBeGreaterThanOrEqual(40);
  const rows = await db.query<{ token_hash: string }>(sql`SELECT token_hash FROM ${T.invitations}`);
  expect(rows).toEqual([{ token_hash: sha256(invitation) }]);
});

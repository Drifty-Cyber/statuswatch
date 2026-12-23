import { describe, expect, it, vi } from "vitest";
import * as crypto from "@/server/crypto";
import { hashPassword, sha256 } from "@/server/crypto";
import { T } from "@/server/db";
import { sql } from "@/server/sql";
import { call, count, createOrg, createToken, createUser, db, freezeTime, orgWithMember, useDatabase } from "./helpers";

useDatabase();

const PASSWORD = "right-password-1";
const withPassword = async (email: string, password = PASSWORD) => createUser({ email, passwordHash: await hashPassword(password) });
const registration = (attrs: Record<string, unknown> = {}) => ({
  name: "Ada",
  email: "ada@example.com",
  password: "correct horse battery",
  organization_name: "Acme Cloud",
  ...attrs,
});
const register = (attrs: Record<string, unknown> = {}, ip?: string) => call("POST", "/auth/register", { body: registration(attrs), ip });
const login = (email: unknown, password: unknown, ip?: string) => call("POST", "/auth/login", { body: { email, password }, ip });

describe("register and login", () => {
  it("registers a user with a new organisation they own", async () => {
    const response = await register({ email: "Ada@Example.com" });

    expect(response.status).toBe(201);
    expect(response.body.organization).toEqual({ slug: "acme-cloud", name: "Acme Cloud" });
    expect(response.body.token).toMatch(/^[A-Za-z0-9]{64}$/);
    const me = await call("GET", "/me", { token: response.body.token });
    expect(me.body.data).toMatchObject({ email: "ada@example.com", organizations: [{ slug: "acme-cloud", role: "owner" }] });
  });

  it("stores passwords and tokens only as hashes", async () => {
    const { body } = await register();
    const [user] = await db.query<{ password_hash: string }>(sql`SELECT password_hash FROM ${T.users}`);
    const [token] = await db.query<{ token_hash: string }>(sql`SELECT token_hash FROM ${T.api_tokens}`);

    expect(user.password_hash).toMatch(/^scrypt\$/);
    expect(user.password_hash).not.toContain("correct horse battery");
    expect(token.token_hash).toBe(sha256(body.token));
    expect(token.token_hash).not.toBe(body.token);
  });

  it("ignores attempts to mass-assign fields", async () => {
    const victim = await createOrg();
    const response = await register({ id: 999, role: "member", organization_id: victim.id, slug: "chosen", password_hash: "x" });

    expect(response.status).toBe(201);
    expect(response.body.organization.slug).toBe("acme-cloud");
    expect(await count("memberships", sql`organization_id = ${victim.id}`)).toBe(0);
  });

  it("requires every field and a long enough password", async () => {
    const empty = await call("POST", "/auth/register", { body: {} });
    expect(empty.status).toBe(422);
    expect(Object.keys(empty.body.errors).sort()).toEqual(["email", "name", "organization_name", "password"]);

    expect((await register({ password: "ninechars" })).body.errors).toHaveProperty("password");
    expect((await register({ password: "x".repeat(129) })).body.errors).toHaveProperty("password");
  });

  it("rejects a password made only of spaces, as Laravel's required rule does", async () => {
    const response = await register({ password: " ".repeat(12) });

    expect(response.status).toBe(422);
  });

  it("does not reveal whether an email is registered on login", async () => {
    await withPassword("known@example.com");

    const wrong = await login("known@example.com", "nope-nope-1");
    const unknown = await login("ghost@example.com", "nope-nope-1");

    expect(wrong.status).toBe(422);
    expect(unknown.status).toBe(422);
    expect(wrong.body).toEqual(unknown.body);
  });

  it("runs a password hash check for an unknown email too", async () => {
    const spy = vi.spyOn(crypto, "verifyPassword");
    try {
      await login("ghost@example.com", "nope-nope-1");

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][1]).toMatch(/^scrypt\$32768\$8\$3\$/);
    } finally {
      spy.mockRestore();
    }
  });

  it("logs in case-insensitively and issues an expiring token", async () => {
    await withPassword("ops@example.com");
    freezeTime("2026-03-01T12:00:00Z");

    const response = await login("  OPS@Example.com ", PASSWORD);

    expect(response.status).toBe(200);
    expect(response.body.expires_at).toBe("2026-03-08T12:00:00.000Z");
    expect((await call("GET", "/me", { token: response.body.token })).status).toBe(200);

    freezeTime("2026-03-08T11:59:59Z");
    expect((await call("GET", "/me", { token: response.body.token })).status).toBe(200);
    freezeTime("2026-03-08T12:00:00Z");
    expect((await call("GET", "/me", { token: response.body.token })).status).toBe(401);
  });

  it.each([
    ["an array", ["known@example.com"], PASSWORD],
    ["an object", { a: 1 }, PASSWORD],
    ["a number", 1, PASSWORD],
    ["an array password", "known@example.com", [PASSWORD]],
    ["a null byte", "known@example.com\u0000", PASSWORD],
  ])("answers 422 to %s", async (_label, email, password) => {
    await withPassword("known@example.com");

    expect((await login(email, password)).status).toBe(422);
  });

  it.each([
    ["an object that cannot become a string", { toString: null, valueOf: null }],
    ["an array holding one", [{ toString: 1 }]],
  ])("answers 422, not 500, to an email that is %s", async (_label, email) => {
    expect((await login(email, PASSWORD)).status).toBe(422);
  });
});

describe("login rate limits", () => {
  it("caps attempts on an account, even with the right password in the end", async () => {
    await withPassword("target@example.com");

    for (let i = 1; i <= 5; i++) expect((await login("target@example.com", `guess-${i}`, "203.0.113.99")).status).toBe(422);

    const blocked = await login(" TARGET@example.com ", PASSWORD, "203.0.113.99");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers?.["Retry-After"])).toBeGreaterThan(0);
  });

  it("caps attempts per IP across accounts", async () => {
    for (let i = 1; i <= 20; i++) expect((await login(`user${i}@example.com`, "x")).status).toBe(422);

    expect((await login("user21@example.com", "x")).status).toBe(429);
    expect((await login("user22@example.com", "x", "203.0.113.200")).status).toBe(422);
  });
});

describe("tokens", () => {
  it("rejects expired tokens", async () => {
    const user = await createUser();
    const token = await createToken(user.id, new Date(Date.now() - 60_000));

    expect((await call("GET", "/me", { token })).status).toBe(401);
  });

  it.each([
    ["empty", ""],
    ["too short", "a".repeat(63)],
    ["too long", "a".repeat(65)],
    ["symbols", `${"a".repeat(63)}'`],
    ["SQL", "' OR 1=1 --"],
    ["huge", "a".repeat(100_000)],
    ["trailing newline", `${"a".repeat(64)}\n`],
    ["unknown", "a".repeat(64)],
  ])("rejects a %s token", async (_label, token) => {
    expect((await call("GET", "/me", { token })).status).toBe(401);
  });

  it("does not accept the stored hash as a token", async () => {
    const user = await createUser();

    expect((await call("GET", "/me", { token: sha256(user.token) })).status).toBe(401);
  });

  it("revokes only the current token on logout", async () => {
    const user = await createUser();
    const other = await createToken(user.id);

    expect((await call("POST", "/auth/logout", { token: user.token })).status).toBe(204);
    expect((await call("GET", "/me", { token: user.token })).status).toBe(401);
    expect((await call("GET", "/me", { token: other })).status).toBe(200);
  });
});

describe("invitations", () => {
  async function invite(email = "new@example.com", role = "member") {
    const owner = await orgWithMember("owner");
    const response = await call("POST", `/orgs/${owner.org.slug}/invitations`, { token: owner.token, body: { email, role } });
    expect(response.status).toBe(201);
    return { ...owner, invitationToken: String(response.body.data.link).split("token=")[1], link: String(response.body.data.link) };
  }
  const accept = (token: string, invitationToken: unknown) => call("POST", "/invitations/accept", { token, body: { token: invitationToken } });

  it("stores only a hash of the invitation token", async () => {
    const { invitationToken, link } = await invite();
    const [row] = await db.query<{ token_hash: string }>(sql`SELECT token_hash FROM ${T.invitations}`);

    expect(link).toBe(`https://statuswatch.test/invite?token=${invitationToken}`);
    expect(invitationToken).toHaveLength(64);
    expect(row.token_hash).toBe(sha256(invitationToken));
    expect(row.token_hash).not.toBe(invitationToken);
  });

  it("lets the invited email join once", async () => {
    const { org, invitationToken } = await invite("new@example.com", "admin");
    const invitee = await createUser({ email: "new@example.com" });

    const first = await accept(invitee.token, invitationToken);
    expect(first.status).toBe(200);
    expect(first.body.data.slug).toBe(org.slug);
    expect((await accept(invitee.token, invitationToken)).status).toBe(404);

    const [membership] = await db.query<{ role: string }>(sql`SELECT role FROM ${T.memberships} WHERE user_id = ${invitee.id}`);
    expect(membership.role).toBe("admin");
  });

  it("refuses an invitation used by a different email", async () => {
    const { invitationToken } = await invite();
    const intruder = await createUser({ email: "intruder@example.com" });

    expect((await accept(intruder.token, invitationToken)).status).toBe(404);
    expect(await count("memberships", sql`user_id = ${intruder.id}`)).toBe(0);
  });

  it("refuses an expired invitation", async () => {
    const { invitationToken } = await invite("late@example.com");
    await db.exec(sql`UPDATE ${T.invitations} SET expires_at = ${new Date(Date.now() - 60_000)}`);
    const late = await createUser({ email: "late@example.com" });

    expect((await accept(late.token, invitationToken)).status).toBe(404);
  });

  it("expires after seven days", async () => {
    freezeTime("2026-03-01T12:00:00Z");
    const { invitationToken } = await invite("late@example.com");
    freezeTime("2026-03-08T12:00:00Z");
    const late = await createUser({ email: "late@example.com" });

    expect((await accept(late.token, invitationToken)).status).toBe(404);
  });

  it("rate-limits invitation token guesses", async () => {
    const user = await createUser();

    for (let i = 0; i < 5; i++) expect((await accept(user.token, crypto.randomToken(64))).status).toBe(404);

    expect((await accept(user.token, crypto.randomToken(64))).status).toBe(429);
  });

  it.each([["short"], ["a".repeat(65)], [`${"a".repeat(63)}%`], [["a".repeat(64)]], [null]])("answers 422 to the malformed token %j", async (bad) => {
    const user = await createUser();

    expect((await accept(user.token, bad)).status).toBe(422);
  });

  it("creates one membership and one 200 for simultaneous acceptance", async () => {
    const { org, invitationToken } = await invite();
    const invitee = await createUser({ email: "new@example.com" });

    const results = await Promise.all(Array.from({ length: 5 }, () => accept(invitee.token, invitationToken)));

    expect(results.map((r) => r.status).sort()).toEqual([200, 404, 404, 404, 404]);
    expect(await count("memberships", sql`organization_id = ${org.id} AND user_id = ${invitee.id}`)).toBe(1);
  });
});

describe("unique accounts and slugs", () => {
  it("gives a new organisation a unique slug", async () => {
    await createOrg({ slug: "acme" });

    const response = await register({ organization_name: "Acme" });

    expect(response.status).toBe(201);
    expect(response.body.organization.slug).toMatch(/^acme-[a-z0-9]{5}$/);
  });

  it.each(["app", "api", "admin", "status", "login", "register", "invite"])("never gives out the reserved slug %s", async (name) => {
    const response = await register({ organization_name: name });

    expect(response.body.organization.slug).toMatch(new RegExp(`^${name}-[a-z0-9]{5}$`));
  });

  it.each([["!!!"], ["\u65e5\u672c\u8a9e"], ["\u00e9".repeat(120)], ["\ufdfa".repeat(120)], ["a".repeat(39) + " b"]])(
    "makes a valid slug from the name %s",
    async (organization_name) => {
      const response = await register({ organization_name });

      expect(response.status).toBe(201);
      expect(response.body.organization.slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(response.body.organization.slug.length).toBeLessThanOrEqual(60);
    },
  );

  it("gives one 201 and one 422 to simultaneous registration with one email", async () => {
    const results = await Promise.all([register({ organization_name: "First" }), register({ email: "ADA@example.com", organization_name: "Second" }, "203.0.113.9")]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(results.find((r) => r.status === 422)?.body.errors).toHaveProperty("email");
    expect(await count("users")).toBe(1);
    expect(await count("organizations")).toBe(1);
  });

  it("gives distinct slugs to simultaneous registrations with one organisation name", async () => {
    const results = await Promise.all([1, 2, 3, 4].map((i) => register({ email: `u${i}@example.com` })));

    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    expect(new Set(results.map((r) => r.body.organization.slug)).size).toBe(4);
    expect(await count("users")).toBe(4);
  });
});

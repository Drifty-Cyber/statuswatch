import { describe, expect, it } from "vitest";
import { T } from "@/server/db";
import { sql } from "@/server/sql";
import { call, count, createToken, createUser, db, orgWithMember, useDatabase } from "./helpers";

useDatabase();

const ownerCount = (orgId: number) => count("memberships", sql`organization_id = ${orgId} AND role = 'owner'`);

async function team() {
  const owner = await orgWithMember("owner");
  const admin = await orgWithMember("admin", owner.org);
  const member = await orgWithMember("member", owner.org);
  return { org: owner.org, owner, admin, member, base: `/orgs/${owner.org.slug}` };
}

describe("members", () => {
  it("lists members and pending invitations without secrets", async () => {
    const { base, owner, member } = await team();
    await call("POST", `${base}/invitations`, { token: owner.token, body: { email: "New@Example.com", role: "member" } });
    await db.exec(sql`
      INSERT INTO ${T.invitations} (organization_id, email, role, token_hash, expires_at)
      VALUES (${owner.org.id}, 'old@example.com', 'member', ${"0".repeat(64)}, ${new Date(Date.now() - 1000)})`);

    const { status, body } = await call("GET", `${base}/members`, { token: member.token });

    expect(status).toBe(200);
    expect(body.data.members).toHaveLength(3);
    expect(Object.keys(body.data.members[0]).sort()).toEqual(["email", "id", "name", "role"]);
    expect(body.data.invitations).toHaveLength(1);
    expect(Object.keys(body.data.invitations[0]).sort()).toEqual(["email", "expires_at", "id", "role"]);
    expect(body.data.invitations[0].email).toBe("new@example.com");
  });

  it("keeps at least one owner", async () => {
    const { base, owner } = await team();

    const demote = await call("PATCH", `${base}/members/${owner.membershipId}`, { token: owner.token, body: { role: "member" } });
    const remove = await call("DELETE", `${base}/members/${owner.membershipId}`, { token: owner.token });

    expect(demote.status).toBe(422);
    expect(demote.body.message).toBe("An organisation must keep at least one owner.");
    expect(remove.status).toBe(422);
    expect(await ownerCount(owner.org.id)).toBe(1);
  });

  it("lets the sole owner keep the owner role and change others", async () => {
    const { base, owner, member } = await team();

    expect((await call("PATCH", `${base}/members/${owner.membershipId}`, { token: owner.token, body: { role: "owner" } })).status).toBe(200);
    const promoted = await call("PATCH", `${base}/members/${member.membershipId}`, { token: owner.token, body: { role: "admin" } });
    expect(promoted.body.data).toEqual({ id: member.membershipId, role: "admin" });
  });

  it.each([["root"], ["OWNER"], [""], [null], [["owner"]], [{ role: "owner" }], [3]])("rejects the role %j", async (role) => {
    const { base, owner, member } = await team();

    expect((await call("PATCH", `${base}/members/${member.membershipId}`, { token: owner.token, body: { role } })).status).toBe(422);
  });

  it.each([["0"], ["-1"], ["1.5"], ["abc"], ["1 OR 1=1"], ["9".repeat(30)], ["999999"]])("answers 404 for the member id %s", async (id) => {
    const { base, owner } = await team();

    expect((await call("DELETE", `${base}/members/${id}`, { token: owner.token })).status).toBe(404);
  });

  it("ends every session of a removed member and nobody else's", async () => {
    const { base, owner, member, admin } = await team();
    const second = await createToken(member.user.id);

    expect((await call("DELETE", `${base}/members/${member.membershipId}`, { token: owner.token })).status).toBe(204);

    expect((await call("GET", "/me", { token: member.token })).status).toBe(401);
    expect((await call("GET", "/me", { token: second })).status).toBe(401);
    expect((await call("GET", "/me", { token: owner.token })).status).toBe(200);
    expect((await call("GET", "/me", { token: admin.token })).status).toBe(200);
    expect((await call("DELETE", `${base}/members/${member.membershipId}`, { token: owner.token })).status).toBe(404);
  });

  it.each(["demote", "remove"])("keeps an owner when two owners %s each other at once", async (action) => {
    for (let round = 0; round < 5; round++) {
      const first = await orgWithMember("owner");
      const second = await orgWithMember("owner", first.org);
      const act = (by: typeof first, target: typeof first) =>
        action === "demote"
          ? call("PATCH", `/orgs/${first.org.slug}/members/${target.membershipId}`, { token: by.token, body: { role: "member" } })
          : call("DELETE", `/orgs/${first.org.slug}/members/${target.membershipId}`, { token: by.token });

      const statuses = (await Promise.all([act(first, second), act(second, first)])).map((r) => r.status);

      // The loser may be refused at authentication or the role check if the winner committed first.
      for (const status of statuses) expect(status).toBeLessThan(500);
      expect(await ownerCount(first.org.id)).toBeGreaterThanOrEqual(1);
    }
  });

  it("keeps an owner when every owner steps down at once", async () => {
    const first = await orgWithMember("owner");
    const owners = [first, await orgWithMember("owner", first.org), await orgWithMember("owner", first.org)];

    const results = await Promise.all(
      owners.map((o) => call("PATCH", `/orgs/${first.org.slug}/members/${o.membershipId}`, { token: o.token, body: { role: "member" } })),
    );

    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 422]);
    expect(await ownerCount(first.org.id)).toBe(1);
  });
});

describe("invitations", () => {
  it.each([
    ["an owner role", { email: "x@example.com", role: "owner" }],
    ["no role", { email: "x@example.com" }],
    ["a bad email", { email: "nope", role: "member" }],
    ["two emails", { email: "a@example.com,b@example.com", role: "member" }],
    ["an array email", { email: ["a@example.com"], role: "member" }],
  ])("rejects %s", async (_label, body) => {
    const { base, owner } = await team();

    expect((await call("POST", `${base}/invitations`, { token: owner.token, body })).status).toBe(422);
    expect(await count("invitations")).toBe(0);
  });

  it("refuses to invite someone who is already a member", async () => {
    const { base, owner, member } = await team();

    const response = await call("POST", `${base}/invitations`, { token: owner.token, body: { email: member.user.email.toUpperCase(), role: "admin" } });

    expect(response.status).toBe(422);
    expect(response.body.errors.email).toEqual(["This person is already a member."]);
  });

  it("revokes an invitation so its link stops working", async () => {
    const { base, owner } = await team();
    const { body } = await call("POST", `${base}/invitations`, { token: owner.token, body: { email: "new@example.com", role: "member" } });
    const invitee = await createUser({ email: "new@example.com" });

    expect((await call("DELETE", `${base}/invitations/${body.data.id}`, { token: owner.token })).status).toBe(204);
    expect((await call("DELETE", `${base}/invitations/${body.data.id}`, { token: owner.token })).status).toBe(404);
    const accept = await call("POST", "/invitations/accept", { token: invitee.token, body: { token: String(body.data.link).split("token=")[1] } });
    expect(accept.status).toBe(404);
  });

  it.each(["removed", "demoted"])("cancels the pending invitations of a %s owner", async (how) => {
    const { base, owner, org } = await team();
    const leaving = await orgWithMember("owner", org);
    const second = await createUser({ email: "second@example.com" });
    const { body } = await call("POST", `${base}/invitations`, { token: leaving.token, body: { email: "second@example.com", role: "admin" } });
    const [m] = await db.query<{ id: number }>(sql`SELECT id FROM ${T.memberships} WHERE user_id = ${leaving.user.id}`);

    if (how === "removed") await call("DELETE", `${base}/members/${m.id}`, { token: owner.token });
    else await call("PATCH", `${base}/members/${m.id}`, { token: owner.token, body: { role: "member" } });

    const accept = await call("POST", "/invitations/accept", { token: second.token, body: { token: String(body.data.link).split("token=")[1] } });
    expect(accept.status).toBe(404);
  });

  it("leaves nothing behind when an owner invites and promotes while being removed", async () => {
    const { base, owner, org } = await team();
    for (let round = 0; round < 5; round++) {
      const leaving = await orgWithMember("owner", org);
      const [m] = await db.query<{ id: number }>(sql`SELECT id FROM ${T.memberships} WHERE user_id = ${leaving.user.id}`);
      await Promise.all([
        call("DELETE", `${base}/members/${m.id}`, { token: owner.token }),
        ...[1, 2, 3].map((i) => call("POST", `${base}/invitations`, { token: leaving.token, body: { email: `r${round}-${i}@example.com`, role: "admin" } })),
      ]);
      expect(await count("memberships", sql`user_id = ${leaving.user.id}`)).toBe(0);
    }
    expect(await count("invitations", sql`accepted_at IS NULL`)).toBe(0);
  });

  it("does not let a removed member rejoin with an older invitation", async () => {
    const { org, base, owner } = await team();
    const invite = async (role: string) => {
      const { body } = await call("POST", `${base}/invitations`, { token: owner.token, body: { email: "ex@example.com", role } });
      return String(body.data.link).split("token=")[1];
    };
    const stale = await invite("admin");
    const used = await invite("member");
    const ex = await createUser({ email: "ex@example.com" });
    expect((await call("POST", "/invitations/accept", { token: ex.token, body: { token: used } })).status).toBe(200);
    const [membership] = await db.query<{ id: number }>(sql`SELECT id FROM ${T.memberships} WHERE user_id = ${ex.id}`);
    await call("DELETE", `${base}/members/${membership.id}`, { token: owner.token });

    const again = await call("POST", "/invitations/accept", { token: await createToken(ex.id), body: { token: stale } });

    expect(again.status).toBe(404);
    expect(await count("memberships", sql`organization_id = ${org.id} AND user_id = ${ex.id}`)).toBe(0);
  });
});

describe("organisation settings", () => {
  it("updates only the fields sent and ignores the rest", async () => {
    const { base, admin, org } = await team();

    const response = await call("PATCH", base, { token: admin.token, body: { status_page_public: false, slug: "stolen", id: 999 } });

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ slug: org.slug, name: org.name, status_page_title: null, status_page_public: false, role: "admin" });
  });

  it("clears the title with null and rejects bad values", async () => {
    const { base, owner } = await team();
    await call("PATCH", base, { token: owner.token, body: { status_page_title: "Status" } });
    const cleared = await call("PATCH", base, { token: owner.token, body: { status_page_title: null } });
    expect(cleared.body.data.status_page_title).toBeNull();

    for (const body of [{ name: "a" }, { name: null }, { name: "a\u0000b" }, { status_page_title: "x".repeat(121) }, { status_page_public: "yes" }]) {
      expect((await call("PATCH", base, { token: owner.token, body })).status).toBe(422);
    }
  });
});

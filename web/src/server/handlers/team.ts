import "server-only";
import { config } from "../config";
import { randomToken, sha256 } from "../crypto";
import { T } from "../db";
import { HttpError, idParam, invalid, noContent, notFound, ok, type ApiResponse, type TenantCtx } from "../http";
import { log } from "../log";
import { sql } from "../sql";
import type { TenantDb } from "../tenancy";
import { Input } from "../validate";

const ROLES = ["owner", "admin", "member"] as const;

export async function members({ tenant, now }: TenantCtx): Promise<ApiResponse> {
  const { db } = tenant;
  const list = await db.query(sql`
    SELECT m.id, u.name, u.email, m.role FROM ${T.memberships} m JOIN ${T.users} u ON u.id = m.user_id
    WHERE m.organization_id = ${db.org} ORDER BY m.id`);
  const invitations = await db.query<{ id: number; email: string; role: string; expires_at: Date }>(sql`
    SELECT id, email, role, expires_at FROM ${T.invitations}
    WHERE organization_id = ${db.org} AND accepted_at IS NULL AND expires_at > ${now} ORDER BY id DESC`);
  return ok({ members: list, invitations: invitations.map((i) => ({ ...i, expires_at: i.expires_at.toISOString() })) });
}

/**
 * Locks every owner row of the organisation, then the member, so two owners demoting or
 * removing each other at the same moment cannot leave the organisation without one. The caller must
 * still be an owner now: their own removal may have been committed after the request was let in.
 */
async function lockMember(db: TenantDb, callerId: number, id: number, keepsOwner: boolean): Promise<{ id: number; user_id: number; role: string }> {
  const rows = await db.query<{ id: number; user_id: number; role: string }>(sql`
    SELECT id, user_id, role FROM ${T.memberships}
    WHERE organization_id = ${db.org} AND (role = 'owner' OR id = ${id}) ORDER BY id FOR UPDATE`);
  if (!rows.some((r) => r.user_id === callerId && r.role === "owner")) throw new HttpError(403, "Your role does not allow this action.");
  const member = rows.find((r) => r.id === id);
  if (!member) throw notFound();
  if (member.role === "owner" && !keepsOwner && rows.filter((r) => r.role === "owner").length <= 1) {
    throw new HttpError(422, "An organisation must keep at least one owner.");
  }
  return member;
}

/** Someone who loses the owner role must not come back through an invitation they handed out before. */
function revokeInvitationsBy(db: TenantDb, userId: number): Promise<number> {
  return db.exec(sql`DELETE FROM ${T.invitations} WHERE organization_id = ${db.org} AND accepted_at IS NULL AND invited_by = ${userId}`);
}

export async function updateMember(ctx: TenantCtx): Promise<ApiResponse> {
  const input = new Input(ctx.body);
  const role = input.oneOf("role", ROLES, { required: true });
  input.done();

  const id = idParam(ctx);
  await ctx.tenant.db.tx(async (db) => {
    const member = await lockMember(db, ctx.user.id, id, role === "owner");
    if (member.role === "owner" && role !== "owner") await revokeInvitationsBy(db, member.user_id);
    await db.exec(sql`UPDATE ${T.memberships} SET role = ${role} WHERE id = ${id} AND organization_id = ${db.org}`);
  });
  return ok({ id, role });
}

export async function removeMember(ctx: TenantCtx): Promise<ApiResponse> {
  const id = idParam(ctx);
  await ctx.tenant.db.tx(async (db) => {
    const member = await lockMember(db, ctx.user.id, id, false);
    await revokeInvitationsBy(db, member.user_id);
    // Ends every session of the removed person; the membership check guards this organisation's rows.
    await db.exec(sql`
      DELETE FROM ${T.api_tokens} WHERE user_id IN (
        SELECT user_id FROM ${T.memberships} WHERE id = ${member.id} AND organization_id = ${db.org})`);
    // An older invitation to the same address must not let them back in.
    await db.exec(sql`
      DELETE FROM ${T.invitations} WHERE organization_id = ${db.org} AND accepted_at IS NULL AND email = (
        SELECT u.email FROM ${T.users} u JOIN ${T.memberships} m ON m.user_id = u.id WHERE m.id = ${id} AND m.organization_id = ${db.org})`);
    await db.exec(sql`DELETE FROM ${T.memberships} WHERE id = ${id} AND organization_id = ${db.org}`);
  });
  return noContent();
}

export async function invite({ tenant, user, body, now }: TenantCtx): Promise<ApiResponse> {
  const input = new Input(body);
  const email = input.email("email", { required: true });
  const role = input.oneOf("role", ["admin", "member"], { required: true });
  input.done();

  // 64 characters from a CSPRNG; only the hash is stored.
  const token = randomToken(64);
  const expiresAt = new Date(now.getTime() + config().invitationDays * 86_400_000);
  const invitation = await tenant.db.tx(async (db) => {
    // Locked, so an owner being removed right now cannot leave an invitation behind.
    const caller = await db.query(sql`
      SELECT 1 FROM ${T.memberships} WHERE organization_id = ${db.org} AND user_id = ${user.id} AND role = 'owner' FOR UPDATE`);
    if (caller.length === 0) throw new HttpError(403, "Your role does not allow this action.");

    const existing = await db.query(sql`
      SELECT 1 FROM ${T.memberships} m JOIN ${T.users} u ON u.id = m.user_id WHERE m.organization_id = ${db.org} AND u.email = ${email}`);
    if (existing.length > 0) throw invalid({ email: "This person is already a member." });

    const [created] = await db.query<{ id: number }>(sql`
      INSERT INTO ${T.invitations} (organization_id, email, role, token_hash, invited_by, expires_at)
      VALUES (${db.org}, ${email}, ${role}, ${sha256(token)}, ${user.id}, ${expiresAt}) RETURNING id`);
    return created;
  });

  // The link is returned once, to the inviter, to share. The token is never logged.
  log("info", "Invitation created", { organization: tenant.organization.slug, invitation_id: invitation.id });
  return ok({ id: invitation.id, email, role, expires_at: expiresAt.toISOString(), link: `${config().webUrl}/invite?token=${token}` }, 201);
}

export async function revokeInvitation(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const deleted = await db.exec(sql`DELETE FROM ${T.invitations} WHERE id = ${idParam(ctx)} AND organization_id = ${db.org}`);
  if (deleted === 0) throw notFound();
  return noContent();
}

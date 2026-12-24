import "server-only";
import { config } from "../config";
import { hashPassword, randomToken, sha256, verifyPassword } from "../crypto";
import { isUniqueViolation, T, type Db } from "../db";
import { HttpError, invalid, noContent, ok, type ApiResponse, type Ctx, type UserCtx } from "../http";
import { sql } from "../sql";
import { Input } from "../validate";

const RESERVED_SLUGS = new Set(["app", "api", "admin", "status", "login", "register", "invite"]);
const DAY_MS = 86_400_000;

async function issueToken(db: Db, userId: number, now: Date): Promise<{ token: string; expires_at: string }> {
  const token = randomToken(64);
  const expiresAt = new Date(now.getTime() + config().sessionDays * DAY_MS);
  await db.exec(sql`DELETE FROM ${T.api_tokens} WHERE user_id = ${userId} AND expires_at <= ${now}`);
  await db.exec(sql`INSERT INTO ${T.api_tokens} (user_id, token_hash, expires_at) VALUES (${userId}, ${sha256(token)}, ${expiresAt})`);
  return { token, expires_at: expiresAt.toISOString() };
}

function slugify(name: string): string {
  const slug = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "");
  return slug || "org";
}

export async function register(ctx: Ctx): Promise<ApiResponse> {
  const input = new Input(ctx.body);
  const name = input.string("name", { required: true, max: 120 });
  const email = input.email("email", { required: true });
  const password = input.string("password", { required: true, min: 10, max: 128, trim: false });
  const orgName = input.string("organization_name", { required: true, min: 2, max: 120 });
  input.done();

  const passwordHash = await hashPassword(password!);
  const base = slugify(orgName!);

  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = attempt === 0 && !RESERVED_SLUGS.has(base) ? base : `${base}-${randomToken(5, "abcdefghijklmnopqrstuvwxyz0123456789")}`;
    try {
      return await ctx.services.db.tx(async (db) => {
        const [user] = await db.query<{ id: number }>(sql`
          INSERT INTO ${T.users} (name, email, password_hash) VALUES (${name}, ${email}, ${passwordHash}) RETURNING id`);
        const [org] = await db.query<{ id: number }>(sql`
          INSERT INTO ${T.organizations} (name, slug, status_page_title) VALUES (${orgName}, ${slug}, ${orgName}) RETURNING id`);
        await db.exec(sql`INSERT INTO ${T.memberships} (organization_id, user_id, role) VALUES (${org.id}, ${user.id}, 'owner')`);
        return { status: 201, body: { ...(await issueToken(db, user.id, ctx.now)), organization: { slug, name: orgName } } };
      });
    } catch (error) {
      if (isUniqueViolation(error, "users_email_unique")) throw invalid({ email: "This email cannot be used. Try signing in instead." });
      if (!isUniqueViolation(error, "organizations_slug_unique")) throw error;
    }
  }
  throw new Error("Could not find a free organisation slug.");
}

let dummyHash: Promise<string> | null = null;

export async function login(ctx: Ctx): Promise<ApiResponse> {
  const input = new Input(ctx.body);
  const email = input.string("email", { required: true, max: 254 });
  const password = input.string("password", { required: true, max: 128, trim: false });
  input.done();

  const { db } = ctx.services;
  const [user] = await db.query<{ id: number; password_hash: string }>(sql`SELECT id, password_hash FROM ${T.users} WHERE email = ${email!.toLowerCase()}`);

  // Always run one hash check, so response time does not reveal which emails exist.
  const valid = await verifyPassword(password!, user?.password_hash ?? (await (dummyHash ??= hashPassword(randomToken(40)))));
  if (!user || !valid) throw invalid({ email: "Email or password is incorrect." });

  return { status: 200, body: await issueToken(db, user.id, ctx.now) };
}

export async function logout(ctx: UserCtx): Promise<ApiResponse> {
  await ctx.services.db.exec(sql`DELETE FROM ${T.api_tokens} WHERE id = ${ctx.user.tokenId}`);
  return noContent();
}

export async function me(ctx: UserCtx): Promise<ApiResponse> {
  const organizations = await ctx.services.db.query(sql`
    SELECT o.slug, o.name, m.role FROM ${T.memberships} m JOIN ${T.organizations} o ON o.id = m.organization_id
    WHERE m.user_id = ${ctx.user.id} ORDER BY m.id`);
  return ok({ id: ctx.user.id, name: ctx.user.name, email: ctx.user.email, organizations });
}

/** The signed-in user joins an organisation with a valid, unexpired, unused invitation addressed to their own email. */
export async function acceptInvitation(ctx: UserCtx): Promise<ApiResponse> {
  const input = new Input(ctx.body);
  const token = input.string("token", { required: true, max: 64, pattern: /^[A-Za-z0-9]{64}$/ });
  input.done();

  return ctx.services.db.tx(async (db) => {
    // The row lock makes the invitation single-use even for simultaneous requests.
    const [invitation] = await db.query<{ id: number; organization_id: number; role: string }>(sql`
      SELECT id, organization_id, role FROM ${T.invitations}
      WHERE token_hash = ${sha256(token!)} AND accepted_at IS NULL AND expires_at > ${ctx.now} AND lower(email) = lower(${ctx.user.email})
      FOR UPDATE`);
    if (!invitation) throw new HttpError(404, "This invitation is invalid or has expired.");

    await db.exec(sql`
      INSERT INTO ${T.memberships} (organization_id, user_id, role) VALUES (${invitation.organization_id}, ${ctx.user.id}, ${invitation.role})
      ON CONFLICT (organization_id, user_id) DO NOTHING`);
    await db.exec(sql`UPDATE ${T.invitations} SET accepted_at = ${ctx.now} WHERE id = ${invitation.id}`);
    const [org] = await db.query(sql`SELECT slug, name FROM ${T.organizations} WHERE id = ${invitation.organization_id}`);
    return ok(org);
  });
}

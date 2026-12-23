import "server-only";
import { sha256 } from "./crypto";
import { T, type Db } from "./db";
import { HttpError, notFound, type ApiRequest, type ApiResponse, type Ctx, type OrganizationRow, type User } from "./http";
import { report } from "./log";
import { enforceLimits } from "./rate-limit";
import { routes, type Route } from "./routes";
import { getServices, type Services } from "./services";
import { sql } from "./sql";
import { roleAtLeast, TenantDb } from "./tenancy";
import type { Role } from "@/lib/types";

const TOKEN = /^[A-Za-z0-9]{64}$/;
const SLUG = /^[a-z0-9-]{1,60}$/;
const ID = /^[1-9][0-9]{0,14}$/;

function matchPath(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    if (!want[i].startsWith(":")) {
      if (want[i] !== got[i]) return null;
      continue;
    }
    const name = want[i].slice(1);
    if (got[i] === "" || (name === "id" && !ID.test(got[i]))) return null;
    params[name] = got[i];
  }
  return params;
}

function findRoute(method: string, path: string): { route: Route; params: Record<string, string> } {
  const allowed: string[] = [];
  for (const route of routes) {
    const params = matchPath(route.pattern, path);
    if (!params) continue;
    if (route.method === method) return { route, params };
    allowed.push(route.method);
  }
  if (allowed.length > 0) throw new HttpError(405, "Method Not Allowed", undefined, { Allow: allowed.join(", ") });
  throw notFound();
}

async function authenticate(db: Db, token: string | null | undefined, now: Date): Promise<User | null> {
  if (!token || !TOKEN.test(token)) return null;
  const [row] = await db.query<User>(sql`
    SELECT u.id, u.name, u.email, t.id AS "tokenId"
    FROM ${T.api_tokens} t JOIN ${T.users} u ON u.id = t.user_id
    WHERE t.token_hash = ${sha256(token)} AND t.expires_at > ${now}`);
  return row ?? null;
}

/**
 * Unknown organisation and "not a member" both end in 404, so a caller cannot learn
 * which organisation slugs exist (ADR 0003).
 */
async function resolveTenant(db: Db, slug: string, userId: number) {
  if (!SLUG.test(slug)) throw notFound();
  const [row] = await db.query<OrganizationRow & { role: Role }>(sql`
    SELECT o.id, o.slug, o.name, o.status_page_title, o.status_page_public, m.role
    FROM ${T.organizations} o JOIN ${T.memberships} m ON m.organization_id = o.id
    WHERE o.slug = ${slug} AND m.user_id = ${userId}`);
  if (!row) throw notFound();
  const { role, ...organization } = row;
  return { db: new TenantDb(db, organization.id), organization, role };
}

async function dispatch(req: ApiRequest, services: Services): Promise<ApiResponse> {
  const now = new Date();
  const { db } = services;
  const { route, params } = findRoute(req.method, req.path);
  const body = req.body !== null && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};

  const ctx: Ctx = {
    req,
    services,
    params,
    query: req.query ?? new URLSearchParams(),
    body,
    ip: req.ip,
    now,
    defer: req.defer ?? ((work) => void work().catch((e) => report(e, "deferred"))),
  };

  if (route.access === "public") {
    await enforceLimits(db, [{ key: `api:ip:${ctx.ip}`, max: 240, seconds: 60 }, ...route.limits(ctx)], now);
    return route.handler(ctx);
  }

  const user = await authenticate(db, req.token, now);
  if (!user) {
    // Counted per IP, so guessing tokens (or hammering the database with bad ones) is capped too.
    await enforceLimits(db, [{ key: `unauthenticated:ip:${ctx.ip}`, max: 240, seconds: 60 }], now);
    throw new HttpError(401, "Unauthenticated.");
  }
  await enforceLimits(db, [{ key: `api:user:${user.id}`, max: 240, seconds: 60 }], now);

  if (route.access === "user") {
    const userCtx = { ...ctx, user };
    await enforceLimits(db, route.limits(userCtx), now);
    return route.handler(userCtx);
  }

  const tenant = await resolveTenant(db, params.organization, user.id);
  if (!roleAtLeast(tenant.role, route.role)) throw new HttpError(403, "Your role does not allow this action.");
  const tenantCtx = { ...ctx, user, tenant };
  await enforceLimits(db, route.limits(tenantCtx), now);
  return route.handler(tenantCtx);
}

/**
 * The single entry to the backend, for HTTP (app/api) and for pages and server actions alike:
 * route, authenticate, resolve the organisation, check the role, rate-limit, handle.
 */
export async function handleApi(req: ApiRequest, services: Services = getServices()): Promise<ApiResponse> {
  try {
    return await dispatch(req, services);
  } catch (error) {
    if (error instanceof HttpError) {
      return { status: error.status, body: { message: error.message, ...(error.errors ? { errors: error.errors } : {}) }, headers: error.headers };
    }
    report(error, `${req.method} ${req.path.slice(0, 200)}`);
    return { status: 500, body: { message: "Server Error" } };
  }
}

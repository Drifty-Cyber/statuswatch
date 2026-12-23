import { afterEach, beforeEach, vi } from "vitest";
import type { Mail, Mailer } from "@/server/alerts/mailer";
import { handleApi } from "@/server/api";
import { overrideConfig } from "@/server/config";
import { randomToken, sha256 } from "@/server/crypto";
import { getDb, T } from "@/server/db";
import type { ApiResponse } from "@/server/http";
import type { Prober, ProbeResult, ProbeTarget } from "@/server/net/prober";
import { TargetGuard } from "@/server/net/target-guard";
import type { Services } from "@/server/services";
import { raw, sql } from "@/server/sql";
import type { Role } from "@/lib/types";

export const db = getDb();

/** A resolver that never touches the network. Unknown hosts get a public address. */
export class FakeResolver {
  calls: string[] = [];
  constructor(public map: Record<string, string[]> = {}) {}
  resolve = async (host: string): Promise<string[]> => {
    this.calls.push(host);
    return this.map[host] ?? ["93.184.215.14"];
  };
}

export const up = (ms = 100, statusCode: number | null = 200): ProbeResult => ({ ok: true, responseTimeMs: ms, statusCode, error: null });
export const down = (error = "Timed out", ms: number | null = null): ProbeResult => ({ ok: false, responseTimeMs: ms, statusCode: null, error });

/** Returns scripted results in order; the last one repeats. */
export class ScriptedProber implements Prober {
  calls = 0;
  targets: ProbeTarget[] = [];
  constructor(public script: ProbeResult[] = [up()]) {}
  async probe(target: ProbeTarget): Promise<ProbeResult> {
    this.targets.push(target);
    return this.script[Math.min(this.calls++, this.script.length - 1)];
  }
}

export class FakeMailer implements Mailer {
  sent: Mail[] = [];
  failures = 0;
  async send(mail: Mail): Promise<void> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error("smtp down");
    }
    this.sent.push(mail);
  }
}

export type TestServices = Services & { resolver: FakeResolver; prober: ScriptedProber; mailer: FakeMailer };

export function makeServices(): TestServices {
  const resolver = new FakeResolver();
  return {
    db,
    resolver,
    guard: new TargetGuard(resolver.resolve),
    prober: new ScriptedProber(),
    mailer: new FakeMailer(),
    // Any test that expects a Slack call replaces this; a stray one fails.
    fetch: (async () => {
      throw new Error("Unexpected network call in a test");
    }) as typeof fetch,
  };
}

/** Services for the current test, rebuilt before each one. */
export let services: TestServices = makeServices();

/** Call once at the top of a server test file: empties every table and resets fakes and config between tests. */
export function useDatabase(): void {
  beforeEach(async () => {
    overrideConfig();
    services = makeServices();
    // Everything else cascades from these. Much faster than TRUNCATE on tiny tables.
    for (const table of [T.organizations, T.users, T.rate_limits]) await db.exec(sql`DELETE FROM ${table}`);
  });
  afterEach(() => {
    vi.useRealTimers();
    overrideConfig();
  });
}

/** Freezes Date only, so timers, sockets and the database driver keep working. */
export function freezeTime(at: Date | string): void {
  if (vi.isFakeTimers()) vi.setSystemTime(new Date(at));
  else vi.useFakeTimers({ toFake: ["Date"], now: new Date(at) });
}

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type TestResponse = Omit<ApiResponse, "body"> & { body: Json };

type CallOptions = { token?: string | null; body?: unknown; ip?: string; query?: Record<string, string>; defer?: "run" | "drop" };

/** Calls the API exactly as pages and the HTTP route do. Deferred work is awaited unless dropped. */
export async function call(method: string, path: string, options: CallOptions = {}): Promise<TestResponse> {
  const deferred: (() => Promise<unknown>)[] = [];
  const response = await handleApi(
    {
      method,
      path,
      body: options.body,
      token: options.token ?? null,
      ip: options.ip ?? "198.51.100.7",
      query: new URLSearchParams(options.query),
      defer: (work) => void deferred.push(work),
    },
    services,
  );
  if (options.defer !== "drop") for (const work of deferred) await work();
  // The same JSON round trip a client would see.
  return { ...response, body: response.body === undefined ? {} : JSON.parse(JSON.stringify(response.body)) };
}

let counter = 0;

export async function createUser(attrs: { email?: string; name?: string; passwordHash?: string } = {}): Promise<{ id: number; email: string; token: string }> {
  const email = attrs.email ?? `user${++counter}-${randomToken(6).toLowerCase()}@example.com`;
  const [user] = await db.query<{ id: number }>(
    sql`INSERT INTO ${T.users} (name, email, password_hash) VALUES (${attrs.name ?? "Test User"}, ${email}, ${attrs.passwordHash ?? "unusable"}) RETURNING id`,
  );
  return { id: user.id, email, token: await createToken(user.id) };
}

export async function createToken(userId: number, expiresAt = new Date(Date.now() + 86_400_000)): Promise<string> {
  const token = randomToken(64);
  await db.exec(sql`INSERT INTO ${T.api_tokens} (user_id, token_hash, expires_at) VALUES (${userId}, ${sha256(token)}, ${expiresAt})`);
  return token;
}

export type TestOrg = { id: number; slug: string; name: string };

export async function createOrg(attrs: { name?: string; slug?: string; public?: boolean } = {}): Promise<TestOrg> {
  const slug = attrs.slug ?? `org-${randomToken(8).toLowerCase()}`;
  const name = attrs.name ?? "Test Org";
  const [org] = await db.query<{ id: number }>(
    sql`INSERT INTO ${T.organizations} (name, slug, status_page_public) VALUES (${name}, ${slug}, ${attrs.public ?? true}) RETURNING id`,
  );
  return { id: org.id, slug, name };
}

/** An organisation (new unless given) with one member of the given role and a valid token. */
export async function orgWithMember(role: Role = "owner", org?: TestOrg) {
  const organization = org ?? (await createOrg());
  const user = await createUser();
  const [membership] = await db.query<{ id: number }>(
    sql`INSERT INTO ${T.memberships} (organization_id, user_id, role) VALUES (${organization.id}, ${user.id}, ${role}) RETURNING id`,
  );
  return { org: organization, user, token: user.token, membershipId: membership.id };
}

/** Inserts a monitor row directly. Column names are test constants. */
export async function createMonitor(orgId: number, attrs: Record<string, unknown> = {}): Promise<Json & { id: number }> {
  const values: Record<string, unknown> = {
    organization_id: orgId,
    name: "Website",
    type: "http",
    url: attrs.type === "tcp" ? null : "https://app.example.com/",
    ...(attrs.type === "tcp" ? { host: "app.example.com", port: 443 } : {}),
    next_check_at: new Date(),
    ...attrs,
  };
  const columns = Object.keys(values);
  const query = columns.slice(1).reduce((q, c) => sql`${q}, ${values[c]}`, sql`${values[columns[0]]}`);
  const [row] = await db.query<Json & { id: number }>(sql`INSERT INTO ${T.monitors} (${raw(columns.join(", "))}) VALUES (${query}) RETURNING *`);
  return row;
}

export async function getMonitor(id: number): Promise<Json> {
  const [row] = await db.query<Json>(sql`SELECT * FROM ${T.monitors} WHERE id = ${id}`);
  return row;
}

export async function count(table: keyof typeof T, where = sql`true`): Promise<number> {
  const [row] = await db.query<{ n: number }>(sql`SELECT count(*) AS n FROM ${T[table]} WHERE ${where}`);
  return row.n;
}

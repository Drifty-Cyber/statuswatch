import "server-only";
import { Pool, types, type PoolClient, type PoolConfig } from "pg";
import { config } from "./config";
import { compile, raw, type Sql } from "./sql";

// Ids and counts fit in a double; averages come back as numeric.
types.setTypeParser(types.builtins.INT8, Number);
types.setTypeParser(types.builtins.NUMERIC, Number);

const TABLES = [
  "users",
  "api_tokens",
  "rate_limits",
  "organizations",
  "memberships",
  "invitations",
  "monitors",
  "check_results",
  "check_rollups",
  "state_changes",
  "incidents",
  "incident_updates",
  "maintenance_windows",
  "maintenance_window_monitors",
  "alert_channels",
  "alert_deliveries",
] as const;

type TableName = (typeof TABLES)[number];

/**
 * Schema-qualified table names. Qualifying every name (instead of setting search_path)
 * is what makes a custom schema safe behind a transaction pooler, where session
 * settings leak between clients.
 */
export const T = Object.defineProperties({} as Record<TableName, Sql>, Object.fromEntries(
  TABLES.map((name) => [name, { enumerable: true, get: () => raw(`"${config().schema}"."${name}"`) }]),
));

/**
 * Cross-tenant database access: sign-in, the dispatcher, rollups and retention only.
 * Request handlers for organisation data use TenantDb (tenancy.ts), which refuses unscoped queries.
 */
export interface Db {
  query<R = Record<string, unknown>>(query: Sql): Promise<R[]>;
  /** Runs a statement and returns the number of affected rows. */
  exec(query: Sql): Promise<number>;
  /** Commits when the callback resolves. Inside a transaction, joins it. */
  tx<R>(fn: (db: Db) => Promise<R>): Promise<R>;
}

class ClientDb implements Db {
  constructor(private readonly client: PoolClient) {}

  async query<R>(query: Sql): Promise<R[]> {
    const { text, values } = compile(query);
    return (await this.client.query(text, values)).rows as R[];
  }

  async exec(query: Sql): Promise<number> {
    const { text, values } = compile(query);
    return (await this.client.query(text, values)).rowCount ?? 0;
  }

  tx<R>(fn: (db: Db) => Promise<R>): Promise<R> {
    return fn(this);
  }
}

export class PoolDb implements Db {
  constructor(private readonly pool: Pool) {}

  async query<R>(query: Sql): Promise<R[]> {
    const { text, values } = compile(query);
    return (await this.pool.query(text, values)).rows as R[];
  }

  async exec(query: Sql): Promise<number> {
    const { text, values } = compile(query);
    return (await this.pool.query(text, values)).rowCount ?? 0;
  }

  async tx<R>(fn: (db: Db) => Promise<R>): Promise<R> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      const result = await fn(new ClientDb(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // A connection that cannot roll back is discarded instead of returned to the pool.
      await client.query("ROLLBACK").catch((e: Error) => (broken = e));
      throw error;
    } finally {
      client.release(broken);
    }
  }

  end(): Promise<void> {
    return this.pool.end();
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * TLS is required, with the certificate and host name verified, for every database that is not
 * on this machine. DATABASE_CA_CERT holds the CA when it is not publicly trusted (Supabase).
 */
export function poolConfig(connectionString: string): PoolConfig {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("The database URL is not valid."); // Without the value: it holds the password.
  }
  // pg lets URL parameters override the ssl option, so sslmode=no-verify in the URL must not win.
  for (const key of [...url.searchParams.keys()]) {
    if (key.startsWith("ssl") || key === "uselibpqcompat") url.searchParams.delete(key);
  }
  const ca = (process.env.DATABASE_CA_CERT ?? "").replaceAll("\\n", "\n").trim();
  // pg connects to ?host= when it is given, so that is the host that counts.
  const host = url.searchParams.get("host") ?? url.hostname;
  const plain = LOCAL_HOSTS.has(host) || host.startsWith("/");

  return {
    connectionString: url.toString(),
    ssl: plain ? false : { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
  };
}

declare global {
  var __statuswatchPool: Pool | undefined;
}

let db: PoolDb | undefined;

/**
 * One small pool per server instance; the transaction pooler multiplexes across instances.
 * Next.js can bundle this module more than once (route handlers and pages), so what the copies
 * share is the plain pg pool. A shared PoolDb would not recognise another copy's Sql class.
 */
export function getDb(): PoolDb {
  return (db ??= new PoolDb((globalThis.__statuswatchPool ??= createPool())));
}

function createPool(): Pool {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");
  const pool = new Pool({
    ...poolConfig(url),
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  });
  // An idle connection dropped by the pooler must not crash the process.
  pool.on("error", (e) => console.error(JSON.stringify({ level: "warn", msg: "Idle database connection lost", error: e.message })));
  return pool;
}

/** SQLSTATE 23505: a unique index refused the row. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const e = error as { code?: string; constraint?: string } | null;
  return e?.code === "23505" && (constraint === undefined || e.constraint === constraint);
}

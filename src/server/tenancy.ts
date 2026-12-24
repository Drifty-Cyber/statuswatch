import "server-only";
import type { Db } from "./db";
import { compile, OrgScope, type Sql } from "./sql";
import type { Role } from "@/lib/types";

/** A programming error: fail loudly rather than return another organisation's rows (ADR 0003). */
export class MissingTenantScope extends Error {
  constructor(message = "This query does not name the current organisation.") {
    super(message);
    this.name = "MissingTenantScope";
  }
}

/**
 * Database access inside one organisation. Every statement must include `${db.org}`
 * (in a WHERE clause or as the inserted organization_id), or it throws before it runs.
 * Composite foreign keys and a trigger in the schema back this up: a row can neither point
 * at another organisation's row nor be moved to another organisation.
 */
export class TenantDb {
  readonly org: OrgScope;

  constructor(
    private readonly db: Db,
    readonly orgId: number,
  ) {
    this.org = new OrgScope(orgId);
  }

  private check(query: Sql): Sql {
    const { scopes } = compile(query);
    if (scopes.length === 0) throw new MissingTenantScope();
    if (scopes.some((s) => s.id !== this.orgId)) throw new MissingTenantScope("This query names a different organisation.");
    return query;
  }

  async query<R = Record<string, unknown>>(query: Sql): Promise<R[]> {
    return this.db.query<R>(this.check(query));
  }

  async exec(query: Sql): Promise<number> {
    return this.db.exec(this.check(query));
  }

  tx<R>(fn: (db: TenantDb) => Promise<R>): Promise<R> {
    return this.db.tx((db) => fn(new TenantDb(db, this.orgId)));
  }
}

const RANK: Record<Role, number> = { owner: 3, admin: 2, member: 1 };

export function roleAtLeast(role: Role, required: Role): boolean {
  return (RANK[role] ?? 0) >= RANK[required];
}

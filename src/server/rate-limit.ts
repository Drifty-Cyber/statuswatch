import "server-only";
import { sha256 } from "./crypto";
import type { Db } from "./db";
import { T } from "./db";
import { HttpError } from "./http";
import { sql } from "./sql";

export type Limit = { key: string; max: number; seconds: number };

/**
 * Fixed-window counters in Postgres, so every serverless instance shares them.
 * Each hit is one atomic upsert: parallel requests cannot both take the last slot.
 * Limits are counted in the order given and the first one exceeded ends it, so put the caller's own
 * limits (IP) first: a blocked caller then cannot use up the allowance of the account they aim at.
 * Keys are hashed because they contain emails and IP addresses.
 */
export async function enforceLimits(db: Db, limits: Limit[], now: Date): Promise<void> {
  for (const limit of limits) {
    const expires = new Date(now.getTime() + limit.seconds * 1000);
    const [row] = await db.query<{ hits: number; expires_at: Date }>(sql`
      INSERT INTO ${T.rate_limits} AS r (key, hits, expires_at) VALUES (${sha256(limit.key)}, 1, ${expires})
      ON CONFLICT (key) DO UPDATE SET
        hits = CASE WHEN r.expires_at <= ${now} THEN 1 ELSE LEAST(r.hits + 1, 1000000) END,
        expires_at = CASE WHEN r.expires_at <= ${now} THEN EXCLUDED.expires_at ELSE r.expires_at END
      RETURNING hits, expires_at`);
    if (row.hits > limit.max) {
      const retryAfter = Math.max(Math.ceil((row.expires_at.getTime() - now.getTime()) / 1000), 1);
      throw new HttpError(429, "Too Many Attempts.", undefined, { "Retry-After": String(retryAfter) });
    }
  }
}

export function pruneLimits(db: Db, now: Date): Promise<number> {
  return db.exec(sql`DELETE FROM ${T.rate_limits} WHERE expires_at < ${now}`);
}

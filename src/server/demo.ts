import "server-only";
import { hashPassword, randomToken } from "./crypto";
import { T, type Db } from "./db";
import { pruneHistory, runRollups } from "./monitoring/rollups";
import { jitterFor } from "./monitoring/slots";
import { sql } from "./sql";

export const DEMO_SLUG = "demo-co";
export const DEMO_EMAIL = "demo@statuswatch.test";

type Spec = { name: string; type: "http" | "keyword" | "tcp"; url?: string; host?: string; port?: number; keyword?: string; uptime: number; ms: number; status: "up" | "down"; isPublic?: boolean };

// The reserved example.* domains only.
const MONITORS: Spec[] = [
  { name: "Website", type: "http", url: "https://example.com/", uptime: 0.999, ms: 180, status: "up" },
  { name: "API", type: "keyword", url: "https://example.org/health", keyword: "ok", uptime: 0.995, ms: 240, status: "up" },
  { name: "Database proxy", type: "tcp", host: "example.net", port: 443, uptime: 0.98, ms: 35, status: "down" },
  { name: "Admin panel", type: "http", url: "https://example.com/admin", uptime: 0.99, ms: 300, status: "up", isPublic: false },
];

/** Repeatable demo data (mulberry32); never used for anything secret. */
function repeatableRandom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A demo organisation with 90 days of history, so the dashboard, charts and status page have
 * something to show. The owner's password is the one given (at least 16 characters) or a random
 * one, returned to the caller exactly once and stored only as a hash.
 */
export async function seedDemo(db: Db, options: { password?: string; now?: Date } = {}): Promise<{ created: false } | { created: true; password: string; generated: boolean }> {
  const now = options.now ?? new Date();
  const given = options.password ?? "";
  if (given !== "" && given.length < 16) throw new Error("DEMO_OWNER_PASSWORD must have at least 16 characters.");
  const password = given || randomToken(24);
  const ago = (days: number, hours = 0, minutes = 0) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days, hours, minutes));

  const created = await db.tx(async (tx) => {
    const [org] = await tx.query<{ id: number }>(sql`
      INSERT INTO ${T.organizations} (name, slug, status_page_title) VALUES ('Demo Co', ${DEMO_SLUG}, 'Demo Co status')
      ON CONFLICT (slug) DO NOTHING RETURNING id`);
    if (!org) return false;

    // An existing account with this address is never taken over: its password would change.
    const [user] = await tx.query<{ id: number }>(sql`
      INSERT INTO ${T.users} (name, email, password_hash) VALUES ('Demo Owner', ${DEMO_EMAIL}, ${await hashPassword(password)}) RETURNING id`);
    await tx.exec(sql`INSERT INTO ${T.memberships} (organization_id, user_id, role) VALUES (${org.id}, ${user.id}, 'owner')`);

    const random = repeatableRandom(42);
    const ids: Record<string, number> = {};

    for (const spec of MONITORS) {
      const [m] = await tx.query<{ id: number }>(sql`
        INSERT INTO ${T.monitors} (organization_id, name, type, url, host, port, keyword, keyword_mode, is_public, status, consecutive_failures, last_checked_at, next_check_at)
        VALUES (${org.id}, ${spec.name}, ${spec.type}, ${spec.url ?? null}, ${spec.host ?? null}, ${spec.port ?? null}, ${spec.keyword ?? null},
          ${spec.keyword ? "present" : null}, ${spec.isPublic ?? true}, ${spec.status}, ${spec.status === "down" ? 3 : 0}, ${now}, ${now}) RETURNING id`);
      await tx.exec(sql`UPDATE ${T.monitors} SET jitter_offset_ms = ${jitterFor(m.id, 60)} WHERE id = ${m.id}`);
      ids[spec.name] = m.id;

      // One result every 30 minutes for 90 days, with occasional short outages.
      const at: Date[] = [];
      const ok: boolean[] = [];
      const ms: (number | null)[] = [];
      for (let t = now.getTime() - 90 * 86_400_000; t < now.getTime(); t += 30 * 60_000) {
        const good = random() < spec.uptime;
        at.push(new Date(t));
        ok.push(good);
        ms.push(good ? Math.round(spec.ms * (0.7 + random() * 0.8)) : null);
      }
      await tx.exec(sql`
        INSERT INTO ${T.check_results} (monitor_id, organization_id, checked_at, ok, status_code, response_time_ms, error)
        SELECT ${m.id}, ${org.id}, r.checked_at, r.ok, CASE WHEN ${spec.type} = 'tcp' THEN NULL WHEN r.ok THEN 200 ELSE 503 END, r.ms,
          CASE WHEN r.ok THEN NULL ELSE 'Simulated outage' END
        FROM unnest(${at.map((d) => d.toISOString())}::timestamptz[], ${ok}::boolean[], ${ms}::integer[]) AS r (checked_at, ok, ms)`);
    }

    const incident = async (monitorId: number | null, title: string, impact: string, source: string, startedAt: Date, resolvedAt: Date | null, updates: [string, string, string, Date][]) => {
      const [row] = await tx.query<{ id: number }>(sql`
        INSERT INTO ${T.incidents} (organization_id, monitor_id, title, status, impact, source, started_at, resolved_at)
        VALUES (${org.id}, ${monitorId}, ${title}, ${resolvedAt ? "resolved" : "investigating"}, ${impact}, ${source}, ${startedAt}, ${resolvedAt}) RETURNING id`);
      for (const [status, kind, message, createdAt] of updates) {
        await tx.exec(sql`
          INSERT INTO ${T.incident_updates} (incident_id, organization_id, status, kind, message, created_at)
          VALUES (${row.id}, ${org.id}, ${status}, ${kind}, ${message}, ${createdAt})`);
      }
    };
    const started = new Date(now.getTime() - 12 * 60_000);
    await incident(ids["Database proxy"], "Database proxy is down", "major", "auto", started, null, [["investigating", "opened", "Connection timed out after confirmation check.", started]]);
    await incident(null, "Slow responses in EU", "minor", "manual", ago(3, 14, 5), ago(3, 15, 20), [
      ["investigating", "opened", "Some requests from Europe are slower than usual.", ago(3, 14, 5)],
      ["resolved", "resolved", "A CDN route was fixed. Response times are back to normal.", ago(3, 15, 20)],
    ]);

    const [window] = await tx.query<{ id: number }>(sql`
      INSERT INTO ${T.maintenance_windows} (organization_id, title, description, starts_at, ends_at)
      VALUES (${org.id}, 'Database upgrade', 'Short read-only period.', ${ago(-2, 2)}, ${ago(-2, 3)}) RETURNING id`);
    await tx.exec(sql`
      INSERT INTO ${T.maintenance_window_monitors} (maintenance_window_id, monitor_id, organization_id) VALUES (${window.id}, ${ids["Database proxy"]}, ${org.id})`);
    return true;
  });
  if (!created) return { created: false };

  // Build the summaries the status page reads, then drop raw rows past retention, as production would.
  await runRollups(db, now, 91 * 24, 92);
  await pruneHistory(db, now);
  return { created: true, password, generated: given === "" };
}

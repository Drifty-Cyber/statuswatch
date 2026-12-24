import "server-only";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { config } from "./config";
import { poolConfig } from "./db";

/** Roles Supabase's Data API uses. They must have no way into this schema. */
const API_ROLES = ["anon", "authenticated"];

/**
 * Re-applied after every migration run, so a new table can never be forgotten: row-level
 * security on with no policies (nobody but the owner sees a row), and no grants at all.
 */
export function lockdownSql(schema: string): string {
  return `
DO $$
DECLARE r record; role_name text;
BEGIN
  FOR r IN SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = '${schema}' LOOP
    EXECUTE format('ALTER TABLE "${schema}".%I ENABLE ROW LEVEL SECURITY', r.tablename);
  END LOOP;
  FOREACH role_name IN ARRAY ARRAY['public', ${API_ROLES.map((r) => `'${r}'`).join(", ")}] LOOP
    IF role_name = 'public' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA "${schema}" FROM %s', role_name);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA "${schema}" FROM %s', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA "${schema}" FROM %s', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA "${schema}" FROM %s', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" REVOKE ALL ON TABLES FROM %s', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" REVOKE ALL ON SEQUENCES FROM %s', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" REVOKE ALL ON FUNCTIONS FROM %s', role_name);
    END IF;
  END LOOP;
END $$;`;
}

/**
 * Applies pending files from db/migrations, each once, all in one transaction. Two runs at
 * the same time are serialised by a transaction-level advisory lock (safe behind a pooler).
 */
export async function migrate(connectionString: string, dir = path.join(process.cwd(), "db", "migrations")): Promise<string[]> {
  const { schema } = config();
  const client = new Client(poolConfig(connectionString));
  await client.connect();
  const applied: string[] = [];

  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${schema}:migrate`]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await client.query(`CREATE TABLE IF NOT EXISTS "${schema}".schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query(`SELECT name FROM "${schema}".schema_migrations`)).rows.map((r: { name: string }) => r.name));

    for (const file of (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort()) {
      if (done.has(file)) continue;
      await client.query((await readFile(path.join(dir, file), "utf8")).replaceAll("{{schema}}", `"${schema}"`));
      await client.query(`INSERT INTO "${schema}".schema_migrations (name) VALUES ($1)`, [file]);
      applied.push(file);
    }

    await client.query(lockdownSql(schema));
    await client.query("COMMIT");
    return applied;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

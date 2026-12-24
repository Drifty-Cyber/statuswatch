import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config, overrideConfig } from "@/server/config";
import { poolConfig } from "@/server/db";
import { lockdownSql, migrate } from "@/server/migrate";
import { Sql, sql } from "@/server/sql";
import { TEST_DATABASE_URL, TEST_SCHEMA } from "../env";
import { db, useDatabase } from "./helpers";

useDatabase();

afterEach(() => {
  vi.unstubAllEnvs();
  overrideConfig();
});

describe("DB_SCHEMA", () => {
  const schema = (value: string) => {
    vi.stubEnv("DB_SCHEMA", value);
    overrideConfig();
    return config().schema;
  };

  it.each([["public"], ['a"b'], ["a'b"], ["Statuswatch"], ["PUBLIC"], ["pg_catalog"], ["1abc"], ["a-b"], ["a.b"], ["a b"], ['x"; drop table users; --'], ["a".repeat(64)]])(
    "refuses %j",
    (value) => {
      expect(() => schema(value)).toThrow("DB_SCHEMA");
    },
  );

  it("defaults to its own schema and accepts plain names", () => {
    expect(schema("")).toBe("statuswatch");
    expect(schema("status_2")).toBe("status_2");
  });
});

describe("poolConfig", () => {
  /** What the pg client would really use, without connecting. */
  const effective = (url: string) => (new Client(poolConfig(url)) as unknown as { connectionParameters: { ssl: unknown; host: string } }).connectionParameters;
  const clean = () => {
    vi.stubEnv("DATABASE_CA_CERT", "");
  };

  it.each([["sslmode=no-verify"], ["sslmode=disable"], ["sslmode=require"], ["ssl=false"], ["ssl=0"], ["sslmode=disable&uselibpqcompat=true"]])(
    "keeps certificate verification for a remote host with %s",
    (query) => {
      clean();
      const url = `postgresql://u:p@db.example.com:5432/app?${query}`;

      expect(poolConfig(url).ssl).toEqual({ rejectUnauthorized: true });
      expect(effective(url).ssl).toEqual({ rejectUnauthorized: true });
    },
  );

  it("adds a configured CA, with escaped newlines restored", () => {
    clean();
    vi.stubEnv("DATABASE_CA_CERT", "line1\\nline2");

    expect(poolConfig("postgresql://u:p@db.example.com/app").ssl).toEqual({ rejectUnauthorized: true, ca: "line1\nline2" });
  });

  it.each([["localhost"], ["127.0.0.1"], ["[::1]"]])("uses no TLS for %s", (host) => {
    clean();

    expect(poolConfig(`postgresql://u:p@${host}:5432/app`).ssl).toBe(false);
  });

  it("treats look-alike hosts as remote", () => {
    clean();
    for (const host of ["localhost.example.com", "127.0.0.1.example.com"]) {
      expect(poolConfig(`postgresql://u:p@${host}/app`).ssl).toEqual({ rejectUnauthorized: true });
    }
    expect(poolConfig("postgresql://localhost:x@db.example.com/app").ssl).toEqual({ rejectUnauthorized: true });
  });

  it("does not let a host parameter send a plain connection to a remote server", () => {
    clean();
    const used = effective("postgresql://u:p@localhost/app?host=db.example.com");

    expect(used.host !== "db.example.com" || used.ssl !== false).toBe(true);
  });

  it("does not put the password in the error for an invalid URL", () => {
    let error: unknown;
    try {
      poolConfig("postgresql://user:s3cretpw@[bad host/app");
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("s3cretpw");
  });
});

describe("migrate", () => {
  it("applies nothing the second time, also when run twice at once", async () => {
    expect(await migrate(TEST_DATABASE_URL)).toEqual([]);
    expect(await Promise.all([migrate(TEST_DATABASE_URL), migrate(TEST_DATABASE_URL)])).toEqual([[], []]);
  });

  it("enables row-level security on every table, with no policy", async () => {
    const tables = await db.query<{ name: string; rls: boolean }>(sql`
      SELECT c.relname AS name, c.relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${TEST_SCHEMA} AND c.relkind IN ('r', 'p')`);

    expect(tables.length).toBeGreaterThanOrEqual(17);
    expect(tables.filter((t) => !t.rls)).toEqual([]);
    expect(await db.query(sql`SELECT 1 FROM pg_policies WHERE schemaname = ${TEST_SCHEMA}`)).toEqual([]);
  });

  it("shuts the Supabase API roles out, even after careless grants", async () => {
    const client = new Client(poolConfig(TEST_DATABASE_URL));
    await client.connect();
    const rows = async (text: string, values: unknown[] = []) => (await client.query(text, values)).rows;
    const schema = `"${TEST_SCHEMA}"`;

    try {
      // Roles are cluster-wide, so nothing here is ever committed.
      await client.query("BEGIN");
      for (const role of ["anon", "authenticated"]) {
        if ((await rows("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).length === 0) await client.query(`CREATE ROLE ${role}`);
        await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
        await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
        await client.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`);
        await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${role}`);
        await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT ALL ON TABLES TO ${role}`);
      }
      expect(await rows("SELECT has_table_privilege('anon', $1, 'SELECT') AS can", [`${TEST_SCHEMA}.users`])).toEqual([{ can: true }]);

      await client.query(lockdownSql(TEST_SCHEMA));
      await client.query(`CREATE TABLE ${schema}.created_later (id int)`);

      for (const role of ["anon", "authenticated"]) {
        expect(await rows("SELECT has_schema_privilege($1, $2, 'USAGE') OR has_schema_privilege($1, $2, 'CREATE') AS can", [role, TEST_SCHEMA])).toEqual([{ can: false }]);
        const tables = await rows(
          `SELECT c.relname AS name, has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS can
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $2 AND c.relkind = 'r'`,
          [role, TEST_SCHEMA],
        );
        expect(tables.map((t) => t.name)).toContain("created_later");
        expect(tables.filter((t) => t.can)).toEqual([]);
        const functions = await rows(
          `SELECT p.proname AS name, has_function_privilege($1, p.oid, 'EXECUTE') AS can
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $2`,
          [role, TEST_SCHEMA],
        );
        expect(functions.length).toBeGreaterThanOrEqual(2);
        expect(functions.filter((f) => f.can)).toEqual([]);

        await client.query("SAVEPOINT attempt");
        await client.query(`SET LOCAL ROLE ${role}`);
        await expect(client.query(`SELECT * FROM ${schema}.users`)).rejects.toMatchObject({ code: "42501" });
        await client.query("ROLLBACK TO SAVEPOINT attempt");
      }
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });
});

it("works when the bundler loads the modules twice, as Next.js does for pages and route handlers", async () => {
  vi.resetModules();
  const [copy, copySql] = [await import("@/server/db"), await import("@/server/sql")];
  expect(copySql.sql``).not.toBeInstanceOf(Sql);
  const rows = await copy.getDb().query(copySql.sql`SELECT count(*) AS n FROM ${copy.T.users} WHERE id = ${0}`);
  expect(rows).toEqual([{ n: 0 }]);
});

import { Client } from "pg";
import { applyTestEnv, TEST_DATABASE_URL, TEST_SCHEMA } from "./env";

/** Rebuilds the test schema from the real migrations once per run. */
export default async function setup(): Promise<void> {
  applyTestEnv();
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await client.end();
  const { migrate } = await import("../src/server/migrate");
  await migrate(TEST_DATABASE_URL);
}

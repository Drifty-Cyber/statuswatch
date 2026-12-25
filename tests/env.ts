/*
 * Tests run against a real Postgres, in their own database and schema. The database name must
 * contain "test", so a mistyped TEST_DATABASE_URL can never truncate real data.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgresql://postgres@127.0.0.1:5432/statuswatch_next_test";
export const TEST_SCHEMA = process.env.TEST_SCHEMA ?? "statuswatch_test";

if (!/test/.test(new URL(TEST_DATABASE_URL).pathname) || !/test/.test(TEST_SCHEMA)) {
  throw new Error("Refusing to run: the test database and schema names must contain 'test'.");
}

export function applyTestEnv(): void {
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.DB_SCHEMA = TEST_SCHEMA;
  process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64"); // Test-only key.
  process.env.WEB_URL = "https://statuswatch.test";
  for (const name of ["VERCEL", "CLIENT_IP_HEADER", "CRON_SECRET", "SLACK_DRIVER", "MAIL_DRIVER", "MONITOR_ALLOW_PRIVATE_NETWORKS"]) delete process.env[name];
}

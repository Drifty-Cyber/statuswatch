import { adminUrl, fail, loadEnv } from "./env";

async function main() {
  loadEnv();
  process.env.DATABASE_URL = adminUrl();
  const { getDb } = await import("../src/server/db");
  const { DEMO_EMAIL, DEMO_SLUG, seedDemo } = await import("../src/server/demo");
  const remote = !["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL).hostname);
  if (remote && process.env.DEMO_SEED_IN_PRODUCTION !== "true") {
    throw new Error("This is not a local database. Set DEMO_SEED_IN_PRODUCTION=true to seed the demo there on purpose.");
  }
  if (remote && !process.env.DEMO_OWNER_PASSWORD) {
    throw new Error("Set DEMO_OWNER_PASSWORD (16 characters or more) for a remote database; a generated one is never printed for it.");
  }

  const result = await seedDemo(getDb(), { password: process.env.DEMO_OWNER_PASSWORD });
  await getDb().end();
  if (!result.created) {
    console.log("The demo organisation already exists; nothing to do.");
    return;
  }
  console.log(`Demo organisation created.\n  Sign in: ${DEMO_EMAIL}`);
  console.log(result.generated ? `  Password (shown once): ${result.password}` : "  Password: the DEMO_OWNER_PASSWORD value.");
  console.log(`  Status page: /status/${DEMO_SLUG}`);
}

main().catch(fail);

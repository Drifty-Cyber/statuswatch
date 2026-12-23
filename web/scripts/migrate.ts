import { adminUrl, fail, loadEnv } from "./env";

async function main() {
  loadEnv();
  const { migrate } = await import("../src/server/migrate");
  const applied = await migrate(adminUrl());
  console.log(applied.length > 0 ? `Applied: ${applied.join(", ")}` : "Nothing to apply; the schema is up to date.");
}

main().catch(fail);

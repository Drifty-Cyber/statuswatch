import { existsSync } from "node:fs";
import path from "node:path";

/** Loads web/.env.local, as Next.js does. Variables already set win. */
export function loadEnv(): void {
  const file = path.join(process.cwd(), ".env.local");
  if (existsSync(file)) process.loadEnvFile(file);
}

/** Migrations and the seed use the direct or session connection when one is given. */
export function adminUrl(): string {
  const url = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL in web/.env.local first (see web/.env.example).");
  return url;
}

/** Prints the message only: a stack or a connection object could contain the database URL. */
export function fail(error: unknown): never {
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
}

import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@": local("./src"), "server-only": local("./tests/stubs/server-only.ts") },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    globalSetup: ["./tests/global-setup.ts"],
    setupFiles: ["./tests/setup.ts"],
    // Server tests share one real Postgres schema, so files run one at a time.
    fileParallelism: false,
    // Generous, because password hashing is slow by design on a busy machine.
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});

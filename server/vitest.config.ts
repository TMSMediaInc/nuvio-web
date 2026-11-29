import { defineConfig } from "vitest/config";

// better-sqlite3 and argon2 are native add-ons; loading them inside vitest's
// default worker_threads pool deadlocks on macOS, so run test files in forks.
export default defineConfig({
  test: {
    pool: "forks",
    include: ["test/**/*.test.ts"],
    testTimeout: 15_000,
    hookTimeout: 30_000
  }
});

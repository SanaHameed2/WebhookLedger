import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Integration files share one Postgres database and one Redis, so files run one after another.
    // This is a root-only option, so it applies to unit tests too.
    fileParallelism: false,
    projects: [
      {
        resolve: { conditions: ["development"] },
        test: {
          name: "unit",
          include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts"],
        },
      },
      {
        resolve: { conditions: ["development"] },
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 120_000,
          pool: "forks",
        },
      },
    ],
  },
});
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        extends: false,
        resolve: { conditions: ["development"] },
        test: {
          name: "unit",
          include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts"],
        },
      },
      {
        extends: false,
        resolve: { conditions: ["development"] },
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 120_000, // Testcontainers startup
          pool: "forks",
          fileParallelism: false,
        },
      },
    ],
  },
});

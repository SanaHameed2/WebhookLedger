import { defineConfig, devices } from "@playwright/test";

// Expects the local stack to be running: `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:web`.
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:5173",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});

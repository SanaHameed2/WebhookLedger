import { defineConfig, devices } from "@playwright/test";

const ci = !!process.env.CI;

// Locally, already-running servers are reused. In CI, Playwright starts the API, worker and dashboard itself.
// The API needs SECRETS_KEK_V1 and ALLOW_DEV_DESTINATIONS (set by the CI job, see .github/workflows/ci.yml).
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  retries: ci ? 1 : 0,
  reporter: ci ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: "http://localhost:5173",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    { command: "pnpm dev:api", url: "http://localhost:3000/healthz", reuseExistingServer: !ci, timeout: 120_000 },
    { command: "pnpm dev:worker", url: "http://localhost:3001/healthz", reuseExistingServer: !ci, timeout: 120_000 },
    { command: "pnpm dev:web", url: "http://localhost:5173", reuseExistingServer: !ci, timeout: 120_000 },
  ],
});
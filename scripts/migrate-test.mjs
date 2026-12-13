// Runs the SQL migrations against the integration-test database (TEST_DATABASE_NAME).
import { spawnSync } from "node:child_process";

const owner = process.env.DATABASE_URL_OWNER;
const name = process.env.TEST_DATABASE_NAME ?? "webhookledger_test";
if (!owner) {
  process.stderr.write("DATABASE_URL_OWNER is required (see .env)\n");
  process.exit(1);
}
const u = new URL(owner);
u.pathname = "/" + name;
const r = spawnSync("pnpm", ["--filter", "@wl/db", "migrate"], {
  stdio: "inherit",
  shell: true,
  env: { ...process.env, DATABASE_URL_OWNER: u.toString() },
});
process.exit(r.status ?? 1);

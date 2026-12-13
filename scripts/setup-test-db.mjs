// Creates (or with --reset, re-creates) the database used by integration tests, so tests never write into
// your development database. Needs a superuser connection string ONLY for this one-off setup:
//   DATABASE_URL_ADMIN=postgres://postgres:<password>@localhost:5432/postgres
// Then run migrations against it with: pnpm db:migrate:test
import pg from "pg";

const admin = process.env.DATABASE_URL_ADMIN;
const name = process.env.TEST_DATABASE_NAME ?? "webhookledger_test";
const reset = process.argv.includes("--reset");
const out = (s) => process.stdout.write(s + "\n");

if (!admin) {
  process.stderr.write("DATABASE_URL_ADMIN is required (superuser), e.g. postgres://postgres:<password>@localhost:5432/postgres\n");
  process.exit(1);
}
if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) {
  process.stderr.write("TEST_DATABASE_NAME must match [a-z][a-z0-9_]*\n");
  process.exit(1);
}
const withDb = (url, db) => {
  const u = new URL(url);
  u.pathname = "/" + db;
  return u.toString();
};

const root = new pg.Client({ connectionString: admin });
await root.connect();
if (reset) {
  await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  out(`dropped database ${name}`);
}
const exists = await root.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
if (exists.rowCount === 0) {
  await root.query(`CREATE DATABASE ${name} OWNER wl_owner`);
  out(`created database ${name}`);
}
await root.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
await root.query(`GRANT CONNECT ON DATABASE ${name} TO wl_owner, wl_app, wl_worker`);
await root.end();

const db = new pg.Client({ connectionString: withDb(admin, name) });
await db.connect();
await db.query("ALTER SCHEMA public OWNER TO wl_owner");
await db.end();
out(`ready: ${name}. Next: pnpm db:migrate:test`);

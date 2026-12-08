#!/usr/bin/env bash
# Runs once on first Postgres container start (docker-entrypoint-initdb.d).
# Creates three least-privilege roles. Managed Postgres: create the same roles by hand
# (see docs/deployment.md) BEFORE running migrations.
set -euo pipefail

: "${WL_OWNER_PASSWORD:?}" "${WL_APP_PASSWORD:?}" "${WL_WORKER_PASSWORD:?}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_pw="$WL_OWNER_PASSWORD" -v app_pw="$WL_APP_PASSWORD" -v worker_pw="$WL_WORKER_PASSWORD" <<'SQL'
-- Owner: runs migrations, owns all objects. Not used at runtime.
CREATE ROLE wl_owner LOGIN PASSWORD :'owner_pw' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- API runtime role: subject to RLS. NEVER BYPASSRLS.
CREATE ROLE wl_app    LOGIN PASSWORD :'app_pw'    NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Worker runtime role: cross-tenant access via explicit, narrow RLS policies + column-level table grants.
CREATE ROLE wl_worker LOGIN PASSWORD :'worker_pw' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

REVOKE ALL ON DATABASE :"DBNAME" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"DBNAME" TO wl_owner, wl_app, wl_worker;
ALTER DATABASE :"DBNAME" OWNER TO wl_owner;
ALTER SCHEMA public OWNER TO wl_owner;
SQL

# Deployment

## Targets

Managed PostgreSQL ≥ 15 (Neon/Supabase/RDS), managed Redis with **`maxmemory-policy noeviction`** and persistence, containers on Fly.io/Render/ECS. Provider-specific steps are added in M7 after an actual deploy; none has been performed.

## First-time database setup (managed Postgres)

Create roles as an admin, then run migrations as `wl_owner`:

```sql
CREATE ROLE wl_owner  LOGIN PASSWORD '…' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE wl_app    LOGIN PASSWORD '…' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE wl_worker LOGIN PASSWORD '…' NOSUPERUSER NOBYPASSRLS;
GRANT CONNECT ON DATABASE webhookledger TO wl_owner, wl_app, wl_worker;
ALTER DATABASE webhookledger OWNER TO wl_owner;
ALTER SCHEMA public OWNER TO wl_owner;
```

The first migration set fails loudly if `wl_app`/`wl_worker` are missing.

## Release order

1. Run migrations (`migrate` image) — must be backward compatible with the *currently running* code.
2. Deploy worker, then API, then web.
3. Rollback = redeploy the previous images. Migrations are forward-only, so every schema change uses **expand/contract**: add (nullable/default) → deploy code that writes both → backfill → switch reads → drop in a later release. Never drop/rename in the same release as the code change.

## Environment

See `.env.example`. API needs `DATABASE_URL_APP`, `REDIS_URL`; worker needs `DATABASE_URL_WORKER`, `REDIS_URL`; migrations need `DATABASE_URL_OWNER`. Behind a proxy, set trust-proxy explicitly (currently `false`).

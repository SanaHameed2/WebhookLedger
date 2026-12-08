# ADR-0005: Tenant isolation with PostgreSQL RLS (fail-closed) plus application scoping

**Status:** Accepted (amended in M1)

## Context
A single missed `WHERE tenant_id` must not become a cross-tenant leak.

## Decision
1. Every tenant table has RLS keyed on `app.tenant_id`, set per transaction with `set_config(..., true)` (works with PgBouncer transaction pooling). No context ⇒ zero rows.
2. Runtime roles are non-owners without BYPASSRLS (`wl_app`, `wl_worker`); migrations run as `wl_owner`. We deliberately do **not** use FORCE RLS.
3. Pre-tenant lookups use narrow SECURITY DEFINER functions (`resolve_source`, `resolve_source_secrets`, `resolve_api_key`, `create_tenant`, `register_user`, `get_login_credentials`).
4. Composite FKs `(id, tenant_id)` make cross-tenant references unrepresentable.
5. **Amendments vs. the review proposal:** (a) the worker needs cross-tenant scans, so it gets explicit `TO wl_worker USING (true)` policies on only the tables it needs, plus narrow grants, instead of BYPASSRLS; (b) `users` also got RLS (the proposal omitted it, which would have exposed a global user directory).

## Alternatives considered
- **Application-only scoping:** one bug away from a breach.
- **Schema-per-tenant / DB-per-tenant:** stronger isolation, much higher migration/ops cost; unjustified at this stage.
- **BYPASSRLS worker role:** simpler but a much wider blast radius.

## Consequences
+ Defence in depth, verified by integration tests running as the real runtime roles.
- Every query must run inside a transaction with context; slight overhead. A bug in policies is possible, hence tests in `tests/integration/schema.test.ts`.
- The worker role can read all tenants' events by design; compromise of the worker credential is a cross-tenant incident (mitigation: network isolation, secret handling).

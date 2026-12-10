# API

## Conventions

- Success: `{ "data": …, "meta"?: … }` · Error: `{ "error": { "code", "message", "request_id", "details"? } }`
- Codes: `validation_error, unauthenticated, forbidden, not_found, conflict, idempotency_conflict, payload_too_large, rate_limited, unavailable, internal_error`
- Every response carries `x-request-id` and `x-correlation-id`; well-formed inbound values are honoured, malformed ones replaced.
- 5xx messages are always generic.

## Authentication

Session cookie (`wl_session`, or `__Host-wl_session` in production): HttpOnly, SameSite=Lax, Secure in production.
Every mutating request (anything but GET) must send `X-CSRF-Token` (returned by register/login/`/auth/me`) and, when
`WEB_ORIGINS` is set, an allowed `Origin`. Workspace routes return **404** (not 403) to non-members.

## Implemented (M2)

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/healthz`, `/readyz` | none | not enveloped, probe-friendly |
| POST | `/api/v1/auth/register` | public | argon2id; 10/h per IP; sets session |
| POST | `/api/v1/auth/login` | public | 10 attempts/15 min per ip+email, identical error for every failure |
| POST | `/api/v1/auth/logout` | session | revokes server-side, 204 |
| GET | `/api/v1/auth/me` | session | user, workspaces, csrf_token |
| GET/POST | `/api/v1/tenants` | session | list mine / create (creator becomes admin, atomically) |
| GET/PATCH | `/api/v1/tenants/:tid` | tenant.read / tenant.update | |
| GET/POST | `/api/v1/tenants/:tid/members` | member.read / member.manage | add existing user by email |
| PATCH/DELETE | `/api/v1/tenants/:tid/members/:uid` | member.manage | 409 if it would remove the last admin |
| GET/POST | `/api/v1/tenants/:tid/sources` | source.read / source.manage | POST returns `signing_secret` once |
| GET/PATCH/DELETE | `/api/v1/tenants/:tid/sources/:sid` | source.read / source.manage | DELETE is a soft delete |
| POST | `/api/v1/tenants/:tid/sources/:sid/secrets/rotate` | secret.rotate | body `{overlap_hours: 0-168}` (default 24); returns new secret once |
| POST | `/api/v1/tenants/:tid/sources/:sid/secrets/:version/revoke` | secret.rotate | previous secrets only; idempotent |
| GET | `/api/v1/tenants/:tid/audit-logs?limit&cursor` | audit.read | keyset pagination, `meta.next_cursor` |

Not implemented yet: ingest, events, attempts, replay, API keys, dashboard stats (M3-M5).

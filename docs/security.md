# Security

Threat model and mitigations are listed with their **implementation status**. "Designed" means not yet built.

| # | Threat | Mitigation | Status |
|---|---|---|---|
| 1 | Cross-tenant data access | RLS fail-closed + app scoping + composite FKs | **Implemented (DB); app layer M2. Tested in CI** |
| 2 | Forged ingest | HMAC-SHA256 over `timestamp.idempotencyKey.rawBody`, `timingSafeEqual`, generic 401 | Designed (M3) |
| 3 | Replay | ±5 min window + idempotency dedupe | Designed (M3) |
| 4 | SSRF via destination | **Config time implemented (M2, unit-tested):** https-only, credentials/ports/internal names/IPv4+IPv6 private & metadata ranges incl. encoded forms. **Delivery time (M4):** DNS resolve, `isBlockedIp` on every address, IP pinning, no redirects | Partial |
| 5 | Secret theft at rest | AES-256-GCM, random nonce, AAD binds ciphertext to tenant:source:version, `key_id`, shown once | **Implemented (M2), unit-tested** |
| 6 | Rotation downtime | active + previous overlap, row-locked rotation | **Implemented (M2); ingest consumes both in M3** |
| 7 | RBAC bypass | central matrix in `domain`, `requireTenant(permission)` on every workspace route, non-members get 404 | **Implemented (M2)** |
| 8 | Session theft / CSRF | SHA-256-hashed server-side sessions, HttpOnly/SameSite=Lax (+Secure, `__Host-` in prod), derived CSRF token, Origin allow-list, argon2id, login throttle | **Implemented (M2)** |
| 9 | Abuse / retry storms | per-tenant + per-destination rate limits, breaker, jittered backoff | Designed (M3/M4) |
| 10 | SQL injection | parameterized queries only; ESLint rule bans interpolated SQL | **Lint rule written (unverified until CI runs)** |
| 11 | Secrets in logs/errors | Pino redact paths; 5xx never leaks internals | **Implemented + unit-tested** |
| 12 | Audit tampering | append-only triggers | **Implemented; tested in CI** |
| 13 | Over-privileged DB credentials | three roles, narrow grants | **Implemented; tested in CI** |

## Known accepted gaps

- KEK is an environment variable (no KMS/HSM).
- Event payloads are not encrypted at rest (retention + log redaction only); payloads may contain PII.
- The worker credential can read all tenants' events by design.
- DBA-level audit tampering requires external log shipping (out of scope).
- HTTP security headers/CORS/rate limiting on the API are M6 items; M1 only sets request ids.

## M2 notes and accepted trade-offs

- Login/register throttling is **in-memory per process**: it multiplies across API instances. Redis-backed limiter lands with M3.
- Registration reveals whether an email is taken (409). Accepted; mitigated by the per-IP limit. Adding a member by email lets a workspace admin learn whether an address has an account.
- `req.ip` is only trustworthy with `TRUST_PROXY=true` behind a trusted proxy.
- Session lookup costs two queries per request (no cache yet).

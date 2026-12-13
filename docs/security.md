# Security

Threat model and mitigations are listed with their **implementation status**. "Designed" means not yet built.

| # | Threat | Mitigation | Status |
|---|---|---|---|
| 1 | Cross-tenant data access | RLS fail-closed + app scoping + composite FKs | **Implemented (DB); app layer M2. Tested in CI** |
| 2 | Forged ingest | HMAC-SHA256 over raw bytes, `timingSafeEqual`, all candidate secrets and signatures evaluated without early exit, one generic 401, dummy HMAC for unknown sources | **Implemented (M3), unit-tested incl. an independent openssl vector** |
| 3 | Replay | +/-5 min signed timestamp window + DB-enforced idempotency (a replay inside the window is a harmless duplicate; changing key or body invalidates the signature) | **Implemented (M3)** |
| 4 | SSRF via destination | **Config time implemented (M2, unit-tested):** https-only, credentials/ports/internal names/IPv4+IPv6 private & metadata ranges incl. encoded forms. **Delivery time (M4a, implemented):** URL re-validated, hostname resolved by a custom `lookup` that rejects the whole lookup if ANY address is internal and connects to the validated IP (no check/use gap), redirects never followed, hard timeouts, 2 KiB response cap | **Implemented (M4a); live-network behaviour covered by integration tests, DNS logic by unit tests** |
| 5 | Secret theft at rest | AES-256-GCM, random nonce, AAD binds ciphertext to tenant:source:version, `key_id`, shown once | **Implemented (M2), unit-tested** |
| 6 | Rotation downtime | active + previous overlap, row-locked rotation | **Implemented (M2); ingest consumes both in M3** |
| 7 | RBAC bypass | central matrix in `domain`, `requireTenant(permission)` on every workspace route, non-members get 404 | **Implemented (M2)** |
| 8 | Session theft / CSRF | SHA-256-hashed server-side sessions, HttpOnly/SameSite=Lax (+Secure, `__Host-` in prod), derived CSRF token, Origin allow-list, argon2id, login throttle | **Implemented (M2)** |
| 9 | Abuse / retry storms | **M3:** per-source and per-tenant rate limits (Redis, fail-open), per-tenant backpressure (503) on outbox backlog. **M4:** per-destination limits, circuit breaker, jittered backoff | Partial |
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

## M3 notes and accepted trade-offs

- **Signing format bug found and fixed before release:** with `.` allowed in idempotency keys, (key `a.b`, body `c`) and (key `a`, body `b.c`) shared a signature. Dots are now forbidden in keys, which makes the encoding injective. A regression test and a mutation check cover it.
- Rate limits are applied **after** authentication so strangers cannot burn a sender's quota. Cost: unauthenticated floods are only bounded by HMAC + two small queries per request; a per-IP failure limiter and edge/WAF protection are M6 hardening.
- Redis limiter is **fail-open**: if Redis is down, rate limiting is skipped (logged) but ingestion continues; durability and backpressure do not depend on Redis.
- Fixed-window counters allow up to 2x the limit across a window boundary.
- Source lookup and secret decryption add a little latency for existing sources vs unknown ones (timing difference exists; the response is identical).
- Body is read in full (<= 1 MiB) before authentication because HMAC needs the raw bytes.

## M4a notes and accepted trade-offs

- The worker can read every tenant's events and decrypt every source's signing secret by design (it must deliver them). Compromise of the worker credential or the KEK is a cross-tenant incident; isolate it network-wise.
- Error messages and response snippets from destinations are redacted (signing secrets, bearer tokens, key=value credentials, JWTs, long hex/base64) and truncated to 2 KiB before storage. Redaction is best effort, not DLP; snippets may still contain customer data.
- Delivery is at-least-once. A crash after the HTTP request but before the result is stored yields a duplicate delivery after recovery (M4b).
- An `ssrf_blocked` result is permanent: it is a configuration problem, not a transient failure.

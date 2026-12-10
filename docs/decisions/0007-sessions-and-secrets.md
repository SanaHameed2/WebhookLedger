# ADR-0007: Server-side sessions and envelope-encrypted secrets

**Status:** Accepted. Implemented in M2 with one refinement: the CSRF token is derived (HMAC of the session id) instead of stored, so it is stable across tabs/reloads and `csrf_token_hash` is kept only as a defence-in-depth record.

## Context
Dashboard auth must be revocable; signing secrets must not be readable from a DB dump.

## Decision
Opaque random session tokens in HttpOnly/Secure/SameSite=Lax cookies; Postgres stores only SHA-256(token) and a CSRF token hash; CSRF header required on mutating requests. Passwords: argon2id. Signing secrets: AES-256-GCM with random 12-byte nonce, `key_id` for KEK versioning (KEK from env in v1; KMS is out of scope and documented). Secrets are shown once at creation/rotation, never returned afterwards. Rotation: new version becomes `active`, previous becomes `previous` with `expires_at`; ingest accepts both during overlap (zero downtime).

## Alternatives considered
- **JWT:** stateless but hard to revoke; refresh/rotation complexity.
- **Hashing signing secrets:** impossible — HMAC verification needs the raw secret, so encryption (not hashing) is required.

## Consequences
+ Immediate revocation; DB leak alone does not reveal secrets or sessions.
- KEK in env is only as safe as the host; KMS/HSM upgrade path recorded as future work.

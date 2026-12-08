# API

## Conventions

- Success: `{ "data": …, "meta"?: … }` · Error: `{ "error": { "code", "message", "request_id", "details"? } }`
- Codes: `validation_error, unauthenticated, forbidden, not_found, conflict, idempotency_conflict, payload_too_large, rate_limited, unavailable, internal_error`
- Every response carries `x-request-id` and `x-correlation-id`; well-formed inbound values are honoured, malformed ones replaced.
- 5xx messages are always generic.

## Implemented (M1)

| Method | Path | Description |
|---|---|---|
| GET | `/healthz` | Liveness. `200 {"status":"ok"}`; never checks dependencies |
| GET | `/readyz` | Readiness. `200`/`503` with `{status, checks:{postgres,redis}}`; 2 s per-check timeout. Health endpoints are not enveloped (probe-friendly) |

All other endpoints from the proposal (auth, tenants, sources, ingest, events, replay, audit) are **not implemented yet**.

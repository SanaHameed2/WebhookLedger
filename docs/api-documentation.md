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

## Ingest (M3)

`POST /api/v1/ingest/:sourceId` : authenticated by signature, **not** by session (no cookie, no CSRF).

| Header | Required | Meaning |
|---|---|---|
| `Content-Type: application/json` | yes | anything else is `415` |
| `X-Ledger-Timestamp` | yes | unix seconds; accepted within +/- 300 s of server time |
| `Idempotency-Key` | yes | 1-255 chars of `A-Z a-z 0-9 _ : ~ + = / @ -`. **No dots** (see ADR-0003) |
| `X-Ledger-Signature` | yes | `v1=<hex>`; several comma-separated values allowed (sender-side rotation) |

`signature = hex( HMAC-SHA256( secret, "<timestamp>.<idempotency-key>." + <raw body bytes> ) )`

Body (signed bytes): `{ "type": "invoice.paid", "data": { ... }, "sequence": 12 }`. `type` 1-255 of `A-Za-z0-9._:-`, `data` must be a JSON object, `sequence` optional non-negative integer (passed through; ordering is **not** guaranteed). Unknown fields are rejected. Max nesting 32, max size per source (default 256 KiB, up to 1 MiB).

Sender example (Node):

```js
import { createHmac, randomUUID } from "node:crypto";
const body = JSON.stringify({ type: "invoice.paid", data: { id: "inv_1" } });
const ts = String(Math.floor(Date.now() / 1000));
const key = "evt_" + randomUUID();                     // stable across retries of the SAME event
const sig = createHmac("sha256", process.env.SIGNING_SECRET).update(`${ts}.${key}.`).update(body).digest("hex");
await fetch(`${API}/api/v1/ingest/${SOURCE_ID}`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-ledger-timestamp": ts, "idempotency-key": key, "x-ledger-signature": `v1=${sig}` },
  body,                                              // send EXACTLY the bytes you signed
});
```

| Status | Meaning |
|---|---|
| `202` | accepted and durably stored: `{event_id, status:"received", duplicate:false}` |
| `200` | duplicate of an earlier identical request: same `event_id`, `duplicate:true` |
| `400` | malformed headers/body/envelope (explicit message) |
| `401` | **one generic answer** for unknown source, bad signature, stale/future timestamp, revoked secret |
| `409` | `idempotency_conflict` (same key, different payload) or source paused/disabled |
| `413` / `415` | too large for this source / not JSON |
| `429` | per-source or per-tenant rate limit; `Retry-After` set |
| `503` | tenant backlog too large (backpressure); `Retry-After: 30` |

The acknowledgement never waits for delivery. The worker then picks the event up from `outbox_events` and delivers it.

## Delivery (outbound, M4)

Each accepted event is POSTed to the source's `destination_url`. Delivery is **at-least-once**: after a worker crash
or a lost acknowledgement the same event can arrive again, so destinations **must de-duplicate on `X-Ledger-Event-Id`**.
Exactly-once delivery is not provided and not claimed.

| Header | Meaning |
|---|---|
| `Idempotency-Key` / `X-Ledger-Event-Id` | the event id (stable across retries and replays) |
| `X-Ledger-Timestamp`, `X-Ledger-Signature: v1=<hex>` | same HMAC protocol as ingest, key = event id, secret = the source's active signing secret |
| `X-Ledger-Delivery-Attempt` | attempt number (continues across replays) |
| `X-Ledger-Event-Type`, `X-Ledger-Source-Timestamp`, `X-Ledger-Sequence` | metadata. **Ordering is not guaranteed**; use the timestamp/sequence if order matters to you |

Body: the exact envelope that was ingested. Verify as in the ingest example, with the event id as the key.

| Destination answers | Result |
|---|---|
| `2xx` | delivered |
| `408`, `425`, `429`, `5xx`, timeout, connection error | retried with full-jitter exponential backoff (honours `Retry-After`, capped) up to the source's `max_attempts` |
| other `4xx`, any `3xx` (redirects are never followed) | **dead-lettered immediately**: fix the cause, then replay |
| resolves to / is an internal address | blocked (`ssrf_blocked`), dead-lettered |

Exhausted or permanently failed events get `status = dead`; a `event.dead_lettered` audit entry is written.

## Events, replay and stats (M5a)

All paths start with `/api/v1/tenants/:tid`. Replay needs the CSRF header like any other mutating request.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/events` | event.read | newest first, no payload; query `status`, `source_id`, `q`, `from`, `to`, `limit`, `cursor`; `meta.next_cursor` |
| GET | `/events/stats?window=24h\|7d` | event.read | `by_status`, `timeline`, `pending`, `dead` |
| GET | `/events/:eventId` | event.read | includes payload; only the destination host is returned |
| GET | `/events/:eventId/attempts` | event.read | ordered by attempt number |
| POST | `/events/:eventId/replay` | event.replay | body `{confirm_delivered}`; 202 when queued |

Replay answers `409` if the event is still in progress, was delivered and `confirm_delivered` is not true, has had its payload purged, or its source was deleted.

Not implemented: API keys.

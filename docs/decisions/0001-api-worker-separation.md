# ADR-0001: Separate API and Worker processes

**Status:** Accepted

## Context
Ingest must acknowledge fast and independently of downstream health. Delivery involves slow, failure-prone outbound HTTP with long retries.

## Decision
Two deployables (`apps/api`, `apps/worker`) sharing `packages/{domain,db,shared}`. The API never calls destinations; it only persists. The worker owns outbox relay, delivery, reaper and reconciler.

## Alternatives considered
- **Single process with in-process queue:** simplest, but a slow destination or deploy restart competes with ingest latency and loses in-flight work.
- **Serverless functions per delivery:** poor fit for long retry schedules, circuit-breaker state and DB leases.

## Consequences
+ Independent scaling and failure domains; API p99 unaffected by destination behaviour.
+ Different DB roles (`wl_app` vs `wl_worker`) enforce least privilege.
- Two images to build/deploy and a shared-package versioning discipline (monorepo mitigates).

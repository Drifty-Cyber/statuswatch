# ADR 0001: Same stack and layout as Gatepass

Status: superseded by [ADR 0009](0009-nextjs-supabase.md)

## Context

Statuswatch is one of several portfolio projects. Gatepass already uses Laravel 13, PostgreSQL, Redis/Horizon, Next.js 16 and a monorepo with `api/`, `web/`, `infra/` and `docs/`. An uptime monitor is mostly a scheduler, a pool of queue workers and a time-series table, which Laravel's scheduler, queues and Horizon cover well. Go or Node would give cheaper concurrent sockets, but the bottleneck at the target scale (thousands of monitors at 30 to 60 second intervals, so tens to low hundreds of checks per second) is worker count and network wait, not language speed.

## Decision

Use the Gatepass stack and layout unchanged. Checks run as queued jobs on a dedicated `checks` queue, alerts on `alerts`, rollups and retention on `default`.

## Consequences

- One mental model across projects; CI and Docker Compose look the same.
- Each PHP worker runs one check at a time, so throughput scales with worker count. A check is bounded by its timeout (max 30 s). With 50 workers and a typical 300 ms response that is well over 100 checks per second. If that ever becomes the limit, the runner is the one piece to rewrite in an async runtime; the queue contract stays.

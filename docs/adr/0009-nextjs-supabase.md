# ADR 0009: One Next.js deployable, with Postgres on Supabase

Status: accepted (2026-12-23). Replaces ADR 0001 (stack), 0002 (tokens between two services) and the queue and scheduler parts of ADR 0004 and 0008. ADR 0003, 0005, 0006 and 0007 keep their decisions; only the implementation moved. The Laravel code was removed on 2026-12-24; commit `996bcff` is the last one that contains it.

## Context

The Laravel version needs a container that never sleeps, Redis, a scheduler process and queue workers. The goal is one deployable on free plans: Next.js on Vercel (Hobby) with Postgres on Supabase (Free). Serverless functions have no background process, so everything that lived in a worker must fit into short, repeatable calls that may overlap or die halfway.

Limits checked in the providers' documentation on 2026-12-23:

| Limit | Value | Effect here |
|---|---|---|
| Vercel Hobby cron | once a day | cannot drive checks |
| Supabase Cron (pg_cron) | down to 1 second | drives checks |
| Vercel Hobby function time | 300 s | plenty; a tick is capped at 120 s |
| Vercel Hobby active CPU | 4 hours a month, per account | the tightest limit |
| Vercel Hobby memory | 360 GB-hours a month, per account | second tightest |
| Supabase Free pooler | 200 clients, 15 server connections | small pools, short transactions |
| Supabase Free database | 500 MB, paused after a week without activity | raw history is 7 days |

## Decisions

**Backend shape.** `web/src/server` holds a framework-free backend with one entry point, `handleApi()`: match the route, authenticate, resolve the organisation, check the role, rate-limit, run the handler. Pages and server actions call it in process; `app/api/[...path]` exposes the same thing as a bearer-token JSON API with the Laravel paths and shapes. There is no second way in, so a page cannot skip a check. The HTTP API never reads the session cookie, so it has no CSRF surface; server actions have Next's origin check.

**Data access: `pg` with a small tagged template.** The queries that matter (claims, rollups, upserts) are hand-written SQL in either world, so an ORM would add a layer without removing any. Every interpolated value is a bind parameter. Table names are always schema-qualified, because `search_path` is session state and does not survive a transaction pooler. `pg` sends unnamed statements, which transaction pooling supports.

**Tenancy.** Handlers get a `TenantDb` whose every statement must contain the current organisation's marker, or it throws before running. The database backs this up: composite foreign keys `(id, organization_id)` make it impossible for a row to point at another organisation's row, and a trigger refuses to move a row.

**Migrations.** Plain SQL files applied by a 60-line runner in one transaction under an advisory lock. The schema name is configurable (`DB_SCHEMA`, default `statuswatch`), so several apps can share one Supabase project. `public` is refused.

**Supabase's Data API stays out.** The schema is not in the exposed list, `anon` and `authenticated` have every grant revoked (also for future tables), and row-level security is on for every table with no policies. Each of the three is enough alone. The lockdown is applied again after every migration run.

**Sign-in.** Our own, not Supabase Auth: the tested semantics (roles, invitations, a sign-in that does not reveal which emails exist, sign-out of removed members) stay the same, and four apps can share a project without sharing a user table. Passwords use scrypt. Session tokens are 64 random characters, stored as SHA-256 hashes, valid for 7 days, and held in an httpOnly cookie. Users of the Laravel version are not carried over.

**Rate limits** are counters in Postgres, updated by one atomic upsert, so they hold across function instances. Limits on the caller's address are counted before those on an account, and one address cannot reach the account-wide sign-in limit alone, so it cannot lock somebody else out. The visitor's address comes only from a header the platform overwrites (`x-vercel-forwarded-for` on Vercel).

**Scheduling.** Supabase Cron calls `POST /api/cron/tick` every minute with a secret kept in Vault, and only if `tick_needed()` finds something due, so an idle deployment costs nothing. A tick claims small batches with `FOR UPDATE SKIP LOCKED`, runs up to 40 probes at a time (20 for one organisation, which take turns), starts nothing new after 40 seconds, and leaves the rest due. Overlapping ticks share the work. A claim carries a lease, so a function that dies loses at most one check of the monitors it held, and a result is only recorded by the holder of the lease.

Claims are made as of the minute the tick belongs to, not the moment the function woke up. Each monitor then has exactly one slot between two ticks; otherwise a slot close to the wake-up time would now and then wait an extra minute.

**Confirmation checks** run straight away in the same function. The debt is a column written with the failing result, so if the function dies, the next tick runs it.

**Alerts** use an outbox. The delivery rows are written in the transaction that opens or resolves the incident, then sent under a lease, up to three attempts. No incident can commit without its alerts, and two functions cannot both hold one. Organisations take turns, and each sends at most 200 an hour; more wait, and expire after a day.

**Shortest interval: 60 seconds.** 30 seconds is not realistic on these plans:

- CPU: a call every 30 seconds is 86,400 a month, which leaves 0.17 seconds of CPU each before the 4-hour allowance is gone, and that allowance is shared by every project on the account. At 60 seconds it is 0.33.
- Storage: a 30-second monitor writes about 20,000 rows a week, about 5 MB with indexes, twice that of a 60-second one.

The form, the API validation and the dispatcher all enforce 60. Paid plans can set `MONITOR_MIN_INTERVAL_SECONDS=30` and `CHECKS_TICK_SECONDS=30`, and change the cron schedule to `30 seconds`.

## Consequences and risks

- Checks start when the tick does: on time to within a few seconds, once a minute. A monitor's own offset inside the minute no longer changes when it is checked, only which tick it belongs to; checks bunch at the start of the minute, spread over the 40 workers.
- One region: a network problem near the function looks like an outage of the target. The confirmation check runs from the same place.
- If Vercel or Supabase is down, nothing is checked, and nobody is told. The free plans carry no uptime promise.
- Alerts are delivered at least once. A function that dies between sending and recording sends again after a minute.
- Exceeding a Hobby allowance can pause every project on that account. Watch usage in the first week. Hobby is also for personal, non-commercial use only.
- `DATABASE_URL` holds the superuser-like `postgres` role, so a leak exposes the whole Supabase project. Statuswatch has a project of its own (`eu-west-1`), so no other app is affected.
- While a cron call is queued, its `Authorization` header sits in `net.http_request_queue`, readable by roles that can sign in to the database. The Data API roles cannot.
- The Free plan has no automatic backups.
- Alert email addresses are not verified, and registration is open. The hourly limits bound the damage (200 emails per organisation, 10 registrations per address), but do not rule out abuse. Verify addresses before enabling SMTP on a public deployment.
- Registration tells a visitor that an email already has an account, at most 10 times an hour per address. Closing this needs email-verified sign-up.
- An attacker with many addresses can still use up an account's 100 sign-in attempts an hour. People already signed in are not affected.
- Per-IP limits treat an IPv6 /64 as one visitor.

# Statuswatch: plan

A self-hosted uptime monitor with public status pages. Each organisation adds HTTP, keyword and TCP monitors that run every 30 or 60 seconds. Incidents open automatically after a confirmed run of failures, alert the team by email and Slack, and resolve themselves when the target recovers. Every organisation gets a public status page with 90-day uptime bars, incident history, manual incidents and maintenance windows.

The portfolio goal is to show senior-level handling of scheduling at scale, flapping, multi-tenancy, SSRF and time-series retention, with proof (tests, written trade-offs) in the repo.

## Stack

| Layer | Choice |
|---|---|
| API | Laravel 13, PHP 8.4, PostgreSQL |
| Queues and cache | Redis, plain `queue:work` workers per queue (`checks`, `alerts`, `default`); Horizon needs pcntl, which local Windows PHP lacks, so it is optional in Docker |
| Web (dashboard and status pages) | Next.js 16, TypeScript |
| Charts | Hand-rolled SVG (no chart dependency; uptime bars and response-time sparklines) |
| Infra | Docker Compose locally, GitHub Actions CI |
| Testing | Pest (API), Vitest (web) |

Repo layout (monorepo, same as Gatepass):

```
Statuswatch/
  api/        Laravel API, scheduler, check workers
  web/        Next.js dashboard and public status pages
  infra/      docker compose, nginx, local fakes
  docs/       ADRs
```

## MVP features

- Sign-up creates an organisation; owner invites team members (owner, admin, member roles).
- Monitors: HTTP(S) (expected status range), keyword (body must or must not contain text), TCP (host and port). Interval 30 or 60 seconds, timeout, failure threshold N.
- Check results with status, response time and error; per-minute and per-hour rollups.
- Incidents open after N consecutive failures confirmed by a second check, resolve after M consecutive successes, with a timeline.
- Flapping detection: monitors that change state too often are marked flapping and alerts are suppressed until they settle.
- Alert channels: email and Slack webhook, logged locally in development.
- Public status page per organisation: components, current status, 90-day uptime bars, incident history, manual incidents and maintenance windows.
- Organisation dashboard: monitor list, response-time chart, uptime percentages, open incidents.

Later: SSL expiry checks, multi-region probes, SMS and PagerDuty, custom status-page domains, subscriber emails, heartbeat (cron) monitors, API keys.

## Data model (core)

- `users`
- `organizations`: slug (unique), name, status_page_title, status_page_public
- `memberships`: organization_id, user_id, role (owner, admin, member)
- `invitations`: organization_id, email, role, token_hash, expires_at, accepted_at
- `monitors`: organization_id, name, type (http, keyword, tcp), url, host, port, method, keyword, keyword_mode, expected_status_min/max, interval_seconds (30, 60), timeout_seconds, failure_threshold, recovery_threshold, status (up, down, pending, paused), is_flapping, consecutive_failures, consecutive_successes, next_check_at, last_checked_at, jitter_offset_ms, public (shown on status page), display_name
- `check_results`: monitor_id, organization_id, checked_at, ok, status_code, response_time_ms, error, is_confirmation (raw, retained 7 days)
- `check_rollups`: monitor_id, organization_id, period (hour, day), bucket_start, checks, failures, avg_ms, max_ms (hourly kept 90 days, daily kept 400 days)
- `state_changes`: monitor_id, from, to, at (input for flapping detection)
- `incidents`: organization_id, monitor_id (null for manual), title, status (investigating, identified, monitoring, resolved), impact (none, minor, major, critical), source (auto, manual), started_at, resolved_at
- `incident_updates`: incident_id, status, message, created_at (the timeline)
- `maintenance_windows`: organization_id, title, starts_at, ends_at, monitor ids (pivot)
- `alert_channels`: organization_id, type (email, slack), config (encrypted: address or webhook URL), enabled
- `alert_deliveries`: alert_channel_id, incident_id, event (opened, resolved), status, attempts, last_error, sent_at (idempotent per channel and event)

## Hard problems

### 1. Scheduling thousands of checks without drift or pile-ups

The scheduler is a single dispatcher loop (one `schedule:run` entry every minute plus a 5-second inner loop, guarded by a Redis lock so only one dispatcher runs). Each monitor stores `next_check_at`. The dispatcher claims due monitors in batches with one conditional update:

```sql
UPDATE monitors SET next_check_at = next_check_at + interval, claimed_until = now() + timeout + 10s
WHERE id IN (SELECT id FROM monitors WHERE next_check_at <= now() AND status <> 'paused'
             AND (claimed_until IS NULL OR claimed_until < now())
             ORDER BY next_check_at LIMIT 500 FOR UPDATE SKIP LOCKED)
RETURNING id
```

- No drift: the next time is `previous scheduled time + interval`, not `finished time + interval`. If the dispatcher was down so long that a monitor is more than one interval behind, it snaps forward to the next slot instead of firing a burst of catch-up checks.
- No pile-ups: `claimed_until` stops a slow check being dispatched again while it still runs. Jobs carry `ShouldBeUnique` keyed on the monitor as a second guard.
- Jitter: each monitor has a fixed `jitter_offset_ms` derived from its id, spreading monitors with the same interval evenly across the interval instead of all firing at second 0. It is stable per monitor so its spacing stays regular.
- Back-pressure: the dispatcher stops claiming when the `checks` queue is deeper than a threshold, and records a "scheduler lag" metric.

Proof: unit tests with a frozen clock for slot arithmetic, snap-forward and jitter spread; feature tests for no double claim, paused monitors skipped and back-pressure.

### 2. Flapping and false alarms

Two layers. Confirmation: after N consecutive failures, a confirmation check runs immediately (a second, independent attempt) before an incident opens. Recovery needs M consecutive successes. Flapping: the number of state changes in the last 30 minutes is compared to a threshold (Nagios-style percent state change). A flapping monitor raises one "flapping" alert, then stays quiet until it is stable for a cool-down window.

### 3. Tenant isolation

Same pattern as PeopleGrid: a `TenantContext` scoped singleton, a `BelongsToOrganization` trait that adds a global scope, stamps new rows and throws when there is no context, and a `ResolveTenant` middleware on `/api/orgs/{org}/*` that returns 404 to non-members. Background jobs run inside `TenantContext::run()`. Proof: a dataset of two organisations and a test for every tenant endpoint that the other organisation's ids return 404.

### 4. SSRF through monitor URLs

A monitor is a "fetch any URL" feature, which is exactly what SSRF needs. The guard:

- Only `http` and `https`; no credentials in URLs; ports limited to a safe list for HTTP and to non-privileged plus common ports for TCP.
- Resolve the host and reject if any address is private, loopback, link-local, CGNAT, multicast, reserved, unspecified, IPv4-mapped IPv6 of those, or a cloud metadata address (169.254.169.254, fd00:ec2::254, metadata.google.internal).
- Re-check at check time, not just at save time (DNS can change: rebinding), and pin the connection to the vetted IP (`CURLOPT_RESOLVE`) so the IP that was checked is the IP that is used.
- Redirects are followed manually, re-validating each hop, at most 5.
- An allowlist env (`MONITOR_ALLOW_PRIVATE_NETWORKS`) exists for self-hosters who want to monitor intranet services; it is off by default.

### 5. Rate limits

Per IP and per email on login, sign-up and invitations; per organisation on monitor writes; per IP on public status pages; per monitor on manual "check now".

### 6. Retention and rollups

Raw `check_results` grow at up to 2,880 rows per monitor per day. An hourly job rolls raw results into hourly buckets and hourly into daily, idempotently (upsert on monitor and bucket). Raw results older than 7 days, hourly older than 90 days and daily older than 400 days are deleted in batches. Status-page uptime bars read daily rollups; the dashboard chart reads raw for the last 24 hours and hourly beyond.

## Security baseline

- Sanctum bearer tokens with expiry, held by the web server in an httpOnly cookie (as Gatepass ADR 0001).
- Policies on every endpoint; cross-tenant access is 404.
- Invitation tokens from a CSPRNG, hashed at rest, 7-day expiry, single use.
- Slack webhook URLs encrypted at rest and validated against `hooks.slack.com`.
- SSRF guard above for every outbound request a tenant can influence.
- Rate limits as above. Secrets only in env.

## Milestones

- [x] M0: repo skeleton, PLAN, ADRs, Laravel and Next.js apps, CI, Docker Compose
- [x] M1: auth, organisations, memberships and invitations, tenancy, monitors CRUD with SSRF guard
- [x] M2: dispatcher and check runners (HTTP, keyword, TCP), check results, rollups and retention
- [x] M3: incidents with confirmation, recovery and timeline, flapping detection, alert channels and deliveries
- [x] M4: public status page API and page, manual incidents, maintenance windows, dashboard with charts
- [x] M5: hardening (rate-limit tests, security headers), demo seeder, README, final pass

## Move to one Next.js app on Supabase (started 2026-12-23)

The API moves from Laravel into `web/`, with PostgreSQL on Supabase and no Redis, scheduler or workers ([ADR 0009](docs/adr/0009-nextjs-supabase.md)). The sections above describe the Laravel version, which stays in `api/` for now.

- [x] N0: decisions (ADR 0009)
- [x] N1: schema, data layer, sign-in, organisations, roles, invitations, tenant isolation
- [x] N2: monitors, SSRF guard and prober, dispatcher driven by the database's cron
- [x] N3: incidents, confirmation, flapping, maintenance, alert outbox, rollups and retention
- [x] N4: pages on the in-app backend, demo seeder, CI, README and deploy guide
- [ ] Deploy to Supabase and Vercel ([guide](docs/deploy-supabase-vercel.md))
- [ ] Remove `api/` once the new version has run in production

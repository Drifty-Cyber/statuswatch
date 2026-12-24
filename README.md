# Statuswatch

An uptime monitor with public status pages. Teams add HTTP, keyword and TCP checks that run every minute. Statuswatch confirms failures before opening an incident, resolves it on recovery, spots flapping monitors, sends email and Slack alerts, and publishes a status page with 90 days of uptime history.

One Next.js 16 app (TypeScript) holds the whole product: dashboard, status pages, JSON API and check runner. PostgreSQL is its only dependency.

- `src/app/`: pages, server actions and API routes; `src/server/`: the backend behind them
- `db/`: migrations and the cron setup for Supabase; `scripts/`: migrate and seed
- `tests/`: server tests against real PostgreSQL; unit tests sit beside the code in `src/lib/`
- `infra/`: Docker Compose file and Dockerfile for self-hosting
- `docs/adr/`: architecture decisions, starting with [ADR 0009](docs/adr/0009-nextjs-supabase.md); [PLAN.md](PLAN.md) has the milestones

To put it online on free plans, follow [docs/deploy-supabase-vercel.md](docs/deploy-supabase-vercel.md).

The first version had a Laravel backend; commit `996bcff` is the last one that contains it.

## Features

- **Organisations and teams.** Every row belongs to an organisation and every query is scoped to it. Owner, admin and member roles. Invitations by link (7 day expiry).
- **Checks.** HTTP (status range), keyword (present or absent in the body) and TCP connect. Every 60 seconds (30 is possible off the free plans), per-check timeout.
- **Incidents.** A monitor goes down only after N consecutive failures plus an immediate confirmation check, and comes back after M successes. Automatic incidents carry a timeline; admins can also post manual incidents and updates.
- **Flapping.** Too many state changes within a window marks a monitor as flapping and holds its alerts until it settles.
- **Maintenance windows.** Suppress new incidents for the monitors they cover and show on the status page.
- **Alerts.** Email and Slack incoming webhooks, one per channel and incident event, with retries. Both are only logged by default (see "Known limits").
- **Status page.** `/status/<slug>`: overall status, components with 90 daily uptime bars, active and recent incidents, upcoming maintenance.
- **Landing page.** Static, with an outage simulation that runs only in the browser on sample data (`src/lib/simulation.ts`).
- **Dashboard.** Counts, 24 hour uptime, open incidents and per-monitor response time charts.

## Running locally

Requirements: Node 24 and PostgreSQL 16 or newer.

```powershell
psql -U postgres -c "CREATE DATABASE statuswatch_next ENCODING 'UTF8' TEMPLATE template0" -c "CREATE DATABASE statuswatch_next_test ENCODING 'UTF8' TEMPLATE template0"
npm ci
Copy-Item .env.example .env.local
```

Fill in `.env.local` (the file explains each value), then:

```powershell
npm run db:migrate
npm run db:seed
npm run dev
```

`db:seed` creates a demo organisation (`demo-co`) with 90 days of simulated history and prints the owner's email and a generated password once. Open http://localhost:3102, sign in, and visit http://localhost:3102/status/demo-co for the public page.

Nothing runs checks by itself locally. "Check now" works, and one scheduler round is:

```powershell
Invoke-RestMethod -Method Post "http://localhost:3102/api/cron/tick?wait=1" -Headers @{ Authorization = "Bearer <CRON_SECRET>" }
```

The demo monitors point at the reserved `example.com`, `example.org` and `example.net` domains, which a round really checks.

## Running with Docker Compose

Copy `infra/.env.example` to `infra/.env`, fill in the first block, then:

```powershell
docker compose -f infra/docker-compose.yml up --build
```

The app is on http://localhost:3102, with a small cron container in place of Supabase's.

**Hosting it another way?** Set `CLIENT_IP_HEADER`. Rate limits are per visitor address, and the app only believes an address from a header your own proxy overwrites (`infra/Caddyfile` shows one). Without it all visitors share one allowance, 20 sign-ins and 120 status page views a minute in total, so one script can lock everybody out. The app never falls back to `X-Forwarded-For`, which anyone can forge, and logs a warning at startup instead. Vercel and the Compose file need nothing.

## Tests and checks

```powershell
npm run lint
npm run typecheck
npm test
npm run build
```

The tests run against real PostgreSQL in the `statuswatch_next_test` database (`TEST_DATABASE_URL` to change it), in a schema they drop and recreate. Network checks use local fakes, never real sites. CI runs the same checks (`.github/workflows/ci.yml`).

## Configuration

Every variable, with where to find it, is in [.env.example](.env.example). Tuning options that rarely need changing are in [src/server/config.ts](src/server/config.ts).

## How the hard parts work

Each is explained in an ADR and proven by tests.

- **Scheduling without a server** ([ADR 0009](docs/adr/0009-nextjs-supabase.md)). The database's cron wakes a function each minute, only when something is due. Each monitor runs on a fixed grid, so lateness never accumulates. Ticks claim due rows in bounded batches with `FOR UPDATE SKIP LOCKED` and a lease: overlapping ticks share the work, a crashed one loses nothing for long.
- **SSRF protection** ([ADR 0005](docs/adr/0005-ssrf-guard.md)). Targets are checked when saved and again before every check: only `http`/`https`, no credentials in URLs, no odd numeric IP forms, and every resolved address must be public. The connection is pinned to the vetted IP (so DNS rebinding cannot swap it), redirects are followed by hand with each hop re-checked, and sensitive TCP ports are blocked.
- **Tenant isolation** ([ADR 0009](docs/adr/0009-nextjs-supabase.md)). Queries without the organisation's scope are refused before they run, composite foreign keys stop cross-organisation links in the database, and non-members get 404. A test sweeps every organisation route.
- **Incidents and flapping** ([ADR 0006](docs/adr/0006-incidents-and-flapping.md)) and **alerting** ([ADR 0008](docs/adr/0008-alerting.md)). A row lock serialises results per monitor; a partial unique index allows one open automatic incident per monitor; alert deliveries are unique per channel, incident and event, and are written in the same transaction as the incident they announce.
- **Retention and rollups** ([ADR 0007](docs/adr/0007-retention-and-rollups.md)). Hourly and daily rollups are idempotent upserts; pruning deletes in batches.

## Security

- Passwords are hashed with scrypt; session tokens are random, expire after 7 days, are stored as hashes, and live in an httpOnly, SameSite cookie.
- Rate limits live in the database, so they hold across server instances: login (per email and per IP), registration, invitations, all writes, manual checks, test alerts, the status page and the API overall. Each one has a test.
- Every organisation endpoint checks membership, and writes check the role.
- The status page uses an allowlist of fields, so targets, errors and private monitors never appear.
- Slack webhook URLs are encrypted at rest (AES-256-GCM) and masked in responses.
- On Supabase, the schema is not exposed to the Data API, its public roles have no grants, and row-level security is on for every table.
- Database connections off this machine need a verified TLS certificate.
- API responses carry `nosniff`, `X-Frame-Options: DENY` and `default-src 'none'`. Pages send a base CSP and forbid framing everywhere except status pages.

## Known limits

- Email and Slack alerts are only logged until `MAIL_DRIVER=smtp` and `SLACK_DRIVER=http` are set.
- Alerts are sent at least once: a crash at the wrong moment can send one twice.
- Checks run from one region, so a network problem there looks like an outage of the target.
- Alert email addresses are not verified, so an admin can direct alerts at any address (rate-limited).
- Invitations are not emailed; the owner sees the link once and shares it.
- There is no password reset yet.
- The CSP does not restrict scripts (`script-src`), because Next.js needs per-request nonces for that.

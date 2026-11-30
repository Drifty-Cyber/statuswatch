# Statuswatch

A self-hosted uptime monitor with public status pages. Teams add HTTP, keyword and TCP checks that run every 30 or 60 seconds. Statuswatch confirms failures before opening an incident, resolves it on recovery, spots flapping monitors, sends email and Slack alerts, and publishes a status page with 90 days of uptime history.

- `api/`: Laravel 13 (PHP 8.4), PostgreSQL, Redis queues and cache
- `web/`: Next.js 16 (TypeScript) dashboard and public status pages
- `infra/`: Docker Compose and Dockerfiles
- `docs/adr/`: architecture decisions; [PLAN.md](PLAN.md) has the data model and milestones

> **About the free demo.** The hosted demo runs on Render's free tier, with the API on Render and the web app on Vercel. Free services sleep after 15 idle minutes, so **the first load can take about a minute**, and **checks only run while the service is awake**. Gaps in the demo's uptime history mean the demo was asleep, not that a site was down. History from before the deploy is simulated, and alerts are only logged. The deployment is described in [docs/deploy-render-vercel.md](docs/deploy-render-vercel.md).

## Features

- **Organisations and teams.** Every row belongs to an organisation and every query is scoped to it. Owner, admin and member roles. Invitations by link (7 day expiry).
- **Checks.** HTTP (status range), keyword (present or absent in the body) and TCP connect. 30 or 60 second intervals, per-check timeout.
- **Incidents.** A monitor goes down only after N consecutive failures plus an immediate confirmation check, and comes back after M successes. Automatic incidents carry a timeline; admins can also post manual incidents and updates.
- **Flapping.** Too many state changes within a window marks a monitor as flapping and holds its alerts until it settles.
- **Maintenance windows.** Suppress new incidents for the monitors they cover and show on the status page.
- **Alerts.** Email and Slack incoming webhooks, each delivered once per incident event, with retries. Slack is logged by default (see "Stubs").
- **Status page.** `/status/<slug>`: overall status, components with 90 daily uptime bars, active and recent incidents, upcoming maintenance.
- **Dashboard.** Counts, 24 hour uptime, open incidents and per-monitor response time charts.

## Running locally (Windows, no Docker)

Requirements: PHP 8.4 with `pdo_pgsql` and `redis` (Laravel Herd works), Composer, Node 22+, PostgreSQL 16+ and Redis (or Memurai on Windows).

```powershell
cd api
composer install
Copy-Item .env.example .env
php artisan key:generate
```

Edit `api/.env` with your PostgreSQL credentials, create the databases, then migrate:

```powershell
psql -U postgres -c "CREATE DATABASE statuswatch" -c "CREATE DATABASE statuswatch_test"
php artisan migrate
php artisan db:seed
```

`db:seed` creates a demo organisation (`demo-co`) with 90 days of history and prints the owner's email and a generated password once. It refuses to run in production.

Run these in separate terminals from `api/`:

```powershell
php artisan serve --port=8000
php artisan schedule:work
php artisan queue:work redis --queue=checks
php artisan queue:work redis --queue=alerts,default
```

Then the web app:

```powershell
cd web
npm ci
Copy-Item .env.example .env.local
npm run dev
```

Open http://localhost:3000, sign in, and visit http://localhost:3000/status/demo-co for the public page. Set `STATUSWATCH_API_URL` in `web/.env.local` if the API is not on port 8000.

Note: the demo monitors point at the reserved `example.com`, `example.org` and `example.net` domains. Once the scheduler and a checks worker are running they will really be checked.

## Running with Docker Compose

```powershell
Copy-Item infra/.env.example infra/.env
```

Fill in `APP_KEY` (from `php artisan key:generate --show`) and a strong `DB_PASSWORD` in `infra/.env`, then:

```powershell
docker compose -f infra/docker-compose.yml up --build
```

The web app is on http://localhost:3000 and Mailpit (to read alert emails) on http://localhost:8025. The API is deliberately not published to the host: only the web container can reach it. Scale check workers with `--scale checks=4`.

## Tests and checks

```powershell
cd api
php artisan test
vendor/bin/pint --test
```

The API suite uses the `statuswatch_test` database and only local fakes (a fake DNS resolver and a scripted prober), never real sites. The `Concurrency` suite opens two real database connections to prove two dispatchers never claim the same check.

```powershell
cd web
npm run lint
npm run typecheck
npm test
npm run build
```

CI runs all of the above (`.github/workflows/ci.yml`).

## Configuration

Statuswatch settings live in `api/config/statuswatch.php` and can be set through `api/.env`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `WEB_URL` | `http://localhost:3000` | Used in invitation and alert links |
| `MONITOR_ALLOW_PRIVATE_NETWORKS` | `false` | Allow checks against private, loopback and link-local addresses. Only for intranet installs. |
| `SANCTUM_EXPIRATION_MINUTES` | `10080` | API token lifetime (7 days) |
| `CHECKS_MAX_BACKLOG` | `5000` | Dispatcher stops enqueuing while the checks queue is this long |
| `FLAP_THRESHOLD`, `FLAP_WINDOW_MINUTES` | `4`, `30` | State changes within the window that mark a monitor as flapping |
| `RETENTION_RAW_DAYS`, `RETENTION_HOURLY_DAYS`, `RETENTION_DAILY_DAYS` | `7`, `90`, `400` | How long each level of history is kept |
| `SLACK_DRIVER` | `log` | `log` writes Slack payloads to the log; `http` really posts them |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | Proxies whose `X-Forwarded-For` is trusted for per-IP rate limits |
| `WEB_PROXY_SECRET` | unset | Shared secret (32+ characters) that lets the web server vouch for the visitor IP when the API is public |
| `MAX_MONITORS_PER_ORG`, `MONITOR_MIN_INTERVAL_SECONDS` | `500`, `30` | Deploy-time caps on monitors per organisation and the shortest interval |
| `DB_SEARCH_PATH` | `public` | PostgreSQL schema to use (created by `php artisan statuswatch:prepare-schema`) |
| `CORS_ALLOWED_ORIGINS` | `WEB_URL` | Comma-separated browser origins allowed by CORS |

## How the hard parts work

Each is explained in an ADR and proven by tests.

- **Scheduling without drift or pile-ups** ([ADR 0004](docs/adr/0004-check-scheduling.md)). Each monitor runs on a fixed grid (`jitter + k * interval`) so lateness never accumulates, and a hash-based jitter spreads monitors across the interval. Dispatchers claim due rows with `FOR UPDATE SKIP LOCKED` and a claim lease, so a slow check is never queued twice, and they back off when the queue is too long.
- **SSRF protection** ([ADR 0005](docs/adr/0005-ssrf-guard.md)). Targets are checked when saved and again before every check: only `http`/`https`, no credentials in URLs, no odd numeric IP forms, and every resolved address must be public. The connection is pinned to the vetted IP (so DNS rebinding cannot swap it), redirects are followed by hand with each hop re-checked, and sensitive TCP ports are blocked.
- **Tenant isolation** ([ADR 0003](docs/adr/0003-tenancy.md)). A global scope on every tenant model, a context that fails loudly when missing, and middleware that returns 404 to non-members. A test sweeps every organisation route for 401 and 404.
- **Incidents and flapping** ([ADR 0006](docs/adr/0006-incidents-and-flapping.md)) and **alerting** ([ADR 0008](docs/adr/0008-alerting.md)). A row lock serialises results per monitor; a partial unique index allows one open automatic incident per monitor; alert deliveries are unique per channel, incident and event.
- **Retention and rollups** ([ADR 0007](docs/adr/0007-retention-and-rollups.md)). Hourly and daily rollups are idempotent upserts; pruning deletes in batches.

## Security

- Passwords are hashed with bcrypt; API tokens expire; the web app keeps the token in an httpOnly, SameSite cookie.
- Rate limits: login (per email and per IP), registration, invitation acceptance (per IP and per user), invitations, all writes, manual checks (per monitor and per user), test alerts, the status page and the API overall. Each one has a test.
- Every organisation endpoint checks membership, and writes check the role.
- The status page uses an allowlist of fields, so targets, errors and private monitors never appear.
- Slack webhook URLs are encrypted at rest and masked in responses.
- Invitation tokens are 64 random characters from a CSPRNG and only their SHA-256 hash is stored.
- API responses carry `nosniff`, `X-Frame-Options: DENY` and `default-src 'none'`. The web app sends a base CSP and forbids framing everywhere except status pages.

## Stubs and known limits

- **Email:** the `log` mailer locally, Mailpit in Docker. No real mail provider is configured.
- **Slack:** logged unless `SLACK_DRIVER=http`.
- **Invitations** are not emailed; the owner sees the link once and shares it.
- The web CSP does not restrict scripts (`script-src`), because Next.js needs per-request nonces for that.
- Horizon is not used; plain `queue:work` workers run each queue.

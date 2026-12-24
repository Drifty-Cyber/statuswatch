# Statuswatch: plan

A self-hosted uptime monitor with public status pages. Each organisation adds HTTP, keyword and TCP monitors that run every 60 seconds. Incidents open automatically after a confirmed run of failures, alert the team by email and Slack, and resolve themselves when the target recovers. Every organisation gets a public status page with 90-day uptime bars, incident history, manual incidents and maintenance windows.

The portfolio goal is to show senior-level handling of scheduling at scale, flapping, multi-tenancy, SSRF and time-series retention, with proof (tests, written trade-offs) in the repo.

## Stack

| Layer | Choice |
|---|---|
| App | Next.js 16 and TypeScript: pages, JSON API and check runner in one deployable |
| Database | PostgreSQL (Supabase when hosted), also used for rate limits, claims and the alert outbox |
| Scheduling | Supabase Cron calls the app; a small cron container does it when self-hosted |
| Charts | Hand-rolled SVG (no chart dependency) |
| Infra | Docker Compose for self-hosting, GitHub Actions CI |
| Testing | Vitest against real PostgreSQL |

## MVP features

- Sign-up creates an organisation; owner invites team members (owner, admin, member roles).
- Monitors: HTTP(S) (expected status range), keyword (body must or must not contain text), TCP (host and port). Interval 60 seconds (30 off the free plans), timeout, failure threshold N.
- Check results with status, response time and error; per-minute and per-hour rollups.
- Incidents open after N consecutive failures confirmed by a second check, resolve after M consecutive successes, with a timeline.
- Flapping detection: monitors that change state too often are marked flapping and alerts are suppressed until they settle.
- Alert channels: email and Slack webhook, logged locally in development.
- Public status page per organisation: components, current status, 90-day uptime bars, incident history, manual incidents and maintenance windows.
- Organisation dashboard: monitor list, response-time chart, uptime percentages, open incidents.

Later: SSL expiry checks, multi-region probes, SMS and PagerDuty, custom status-page domains, subscriber emails, heartbeat (cron) monitors, API keys.

The data model is in `web/db/migrations`. The hard problems, and how each is solved, are in the [README](README.md) and the [ADRs](docs/adr).

## Milestones

- [x] M0 to M5: first version with a Laravel API, Redis and queue workers (last contained in commit `996bcff`)
- [x] N0 to N4: one Next.js app on PostgreSQL ([ADR 0009](docs/adr/0009-nextjs-supabase.md)), started 2026-12-23
- [x] Laravel version removed, 2026-12-24
- [ ] Deploy to Supabase and Vercel ([guide](docs/deploy-supabase-vercel.md))

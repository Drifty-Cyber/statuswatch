# Deploying the demo: Render (API) and Vercel (web)

> This guide is for the earlier Laravel version. For the current one, see [deploy-supabase-vercel.md](deploy-supabase-vercel.md). The web app in this branch no longer talks to the Laravel API.

This is a small, free demo deployment. For a real installation use `infra/docker-compose.yml`.

- **Render** runs the whole backend in one free web service (Docker): the HTTP API, one queue worker for every queue, and the scheduler, under supervisord, on Render's `$PORT`.
- **Vercel** runs the Next.js app from `web/`.
- **Database:** a shared free Render Postgres. Statuswatch keeps everything in its own schema, `statuswatch`.
- **Redis:** a shared free Render Key Value (25 MB). Statuswatch uses logical DB 3 and the key prefix `statuswatch_`.
- **Region:** Frankfurt for every Render resource.

## Limits of the free demo

- **Free Render services sleep after 15 idle minutes.** While asleep, no checks run and no alerts are sent. The first request wakes the service, which can take about a minute. Uptime history therefore has gaps that reflect the demo sleeping, not the monitored sites.
- **The demo organisation's history before the deploy is simulated** by the seeder, so the status page is not empty on day one.
- **Caps:** at most `MAX_MONITORS_PER_ORG` monitors per organisation, and no interval shorter than `MONITOR_MIN_INTERVAL_SECONDS` (60). Both keep outbound traffic and memory low. Monitors saved before the floor was raised are also slowed to it.
- **Alerts are logged, not sent:** the mail driver is `log` and Slack is in `log` mode.
- **The SSRF guard stays on** (`MONITOR_ALLOW_PRIVATE_NETWORKS=false`).

## Render web service

| Setting | Value |
| --- | --- |
| Runtime | Docker |
| Dockerfile path | `./infra/render/Dockerfile` |
| Docker build context | `.` (the repository root) |
| Health check path | `/up` |
| Plan | Free |
| Region | Frankfurt |

On every start, the entrypoint (`infra/render/start.sh`) runs these steps in order:

1. Adds the `base64:` prefix to `APP_KEY` if it is missing.
2. Caches the config and routes.
3. Creates the `statuswatch` schema if it does not exist.
4. Runs `migrate --force`.
5. Seeds the demo organisation only if it does not exist yet.
6. Starts supervisord.

It never drops anything.

### Render environment variables

Kinds:
- **generated:** Render `generateValue: true`.
- **from database / from Key Value:** linked with `fromDatabase` or `fromService`.
- **plain:** a fixed value set in the Blueprint.
- **fill in after deploy:** set by hand once the other side has a URL.

| Variable | Kind | Value |
| --- | --- | --- |
| `APP_KEY` | generated | Bare base64; the entrypoint adds `base64:` |
| `APP_ENV` | plain | `production` |
| `APP_DEBUG` | plain | `false` |
| `APP_URL` | fill in after deploy | `https://<render-service>.onrender.com` |
| `LOG_CHANNEL` | plain | `stderr` |
| `LOG_LEVEL` | plain | `info` |
| `DB_CONNECTION` | plain | `pgsql` |
| `DATABASE_URL` | from database | `connectionString` of the shared Postgres (internal URL) |
| `DB_SEARCH_PATH` | plain | `statuswatch` |
| `REDIS_URL` | from Key Value | `connectionString` of the shared Key Value (internal URL) |
| `REDIS_DB` | plain | `3` |
| `REDIS_CACHE_DB` | plain | `3` (keeps the cache in the same logical DB; the prefix separates keys) |
| `REDIS_PREFIX` | plain | `statuswatch_` |
| `QUEUE_CONNECTION` | plain | `redis` |
| `CACHE_STORE` | plain | `redis` |
| `SESSION_DRIVER` | plain | `array` (the API is stateless) |
| `MAIL_MAILER` | plain | `log` |
| `SLACK_DRIVER` | plain | `log` |
| `WEB_URL` | fill in after deploy | The Vercel URL, for example `https://statuswatch.vercel.app` (used in links and as the CORS origin) |
| `CORS_ALLOWED_ORIGINS` | plain, optional | Comma-separated origins. Defaults to `WEB_URL`; never `*` |
| `TRUSTED_PROXIES` | plain | `*` (trusts only Render's own proxy, the immediate peer, so direct callers are rate-limited by their real IP) |
| `WEB_PROXY_SECRET` | generated | Copy the same value to Vercel. With it, the API trusts the visitor IP that the web app forwards. |
| `MONITOR_ALLOW_PRIVATE_NETWORKS` | plain | `false` |
| `MAX_MONITORS_PER_ORG` | plain | `5` |
| `MONITOR_MIN_INTERVAL_SECONDS` | plain | `60` |
| `CHECKS_MAX_BACKLOG` | plain | `200` |
| `CHECKS_BATCH_SIZE` | plain | `50` |
| `SANCTUM_EXPIRATION_MINUTES` | plain | `1440` |
| `DEMO_SEED` | plain | `true` |
| `DEMO_SEED_IN_PRODUCTION` | plain | `true` |
| `DEMO_OWNER_PASSWORD` | generated | The demo owner's password (`demo@statuswatch.test`). Read it in the Render dashboard; it is never printed in logs. |

`PORT` is set by Render. The image defaults to `10000`.

Creating the service by hand rather than from a Blueprint? Generate the three secrets yourself with a CSPRNG, for example run `openssl rand -base64 32` once for each of `APP_KEY`, `WEB_PROXY_SECRET` and `DEMO_OWNER_PASSWORD`. Paste each one into Render's dashboard as a secret, never into the repository. Link `DATABASE_URL` and `REDIS_URL` by copying each resource's **Internal** connection URL.

## Vercel project

| Setting | Value |
| --- | --- |
| Root Directory | `web` |
| Framework preset | Next.js |
| Node.js version | 22.x |

When Vercel builds (it sets `VERCEL`), `next.config.ts` skips `output: "standalone"`. Docker still gets the standalone server.

### Vercel environment variables

| Variable | Kind | Value |
| --- | --- | --- |
| `STATUSWATCH_API_URL` | fill in after deploy | `https://<render-service>.onrender.com/api` |
| `WEB_PROXY_SECRET` | fill in after deploy | The same value Render generated for `WEB_PROXY_SECRET` (secret; mark it Sensitive) |
| `STATUS_PAGE_NOTICE` | plain, optional | For example: `Free demo: checks only run while the server is awake, and the first load can take about a minute.` |

All three are server-side only; none is exposed to the browser.

## How the visitor IP reaches the rate limiter

Vercel calls the API from shared egress IPs that change. Trusting forwarded headers by source address would either lump every visitor together or let anyone spoof an IP. The web app instead sends two headers: `X-Statuswatch-Client-Ip`, taken from Vercel's own `X-Forwarded-For`, and `X-Statuswatch-Proxy-Secret`. The API uses that IP only when the secret matches (constant-time comparison, at least 32 characters). Otherwise it falls back to `TRUSTED_PROXIES` handling. Both headers are removed before the request reaches the app.

## Order of operations

1. Create the Render service, from a Blueprint or by hand, with the variables above (generated or pasted `APP_KEY`, `WEB_PROXY_SECRET` and `DEMO_OWNER_PASSWORD`). Wait for `/up` to return 200.
2. Create the Vercel project with Root Directory `web`. Set `STATUSWATCH_API_URL` to the Render URL plus `/api`, and copy `WEB_PROXY_SECRET` from Render.
3. Set `WEB_URL` (and `APP_URL`) on Render to the final URLs, then redeploy Render.
4. Open `https://<vercel-app>/status/demo-co`, and sign in as `demo@statuswatch.test` with `DEMO_OWNER_PASSWORD`.

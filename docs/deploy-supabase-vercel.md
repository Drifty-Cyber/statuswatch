# Deploying to Supabase and Vercel

One Vercel project (the `web/` folder) and one Supabase project that nothing else uses. Both are in Ireland: Supabase `eu-west-1`, Vercel `dub1`. Decisions and limits are in [ADR 0009](adr/0009-nextjs-supabase.md).

Type secrets only into Supabase, Vercel or the gitignored `web/.env.hosted.local`. Keep hosted values out of `web/.env.local`: local development reads that file and would write to the real database.

Good to know first:

- Vercel's Hobby plan is for personal, non-commercial use, and its monthly allowance (4 CPU hours, 360 GB-hours of memory) is shared by all projects on the account.
- Supabase's Free plan allows 2 active projects, stops at 500 MB, pauses after a week without activity, and has no backups.
- The shortest check interval is 60 seconds.

## 1. Supabase

1. Create the project in **West EU (Ireland)**, `eu-west-1`.
2. Under **Database > Settings > SSL Configuration**, download the certificate.
3. Under **Connect**, copy two connection strings: **Session pooler** (port 5432) and **Transaction pooler** (port 6543).
4. In `web/.env.hosted.local`, set `DATABASE_ADMIN_URL` to the session pooler string, `DATABASE_CA_CERT` to the certificate text in double quotes, and `DB_SCHEMA=statuswatch`.
5. From `web/`, create the tables:

   ```powershell
   npx tsx --env-file=.env.hosted.local --conditions=react-server scripts/migrate.ts
   ```

   This also locks the schema: row-level security on every table, and no access for Supabase's `anon` and `authenticated` roles.
6. Under **Settings > API > Exposed schemas**, check that `statuswatch` is **not** listed.

## 2. Vercel

1. Import the repository and set **Root Directory** to `web`. The framework is detected; leave the build settings alone.
2. The region needs no setting: [web/vercel.json](../web/vercel.json) puts the functions in Dublin (`dub1`), next to the database. A page makes about seven database round trips one after another, so distance shows. From a computer 125 ms away from the database, pages took 0.4 to 1 second. If the database ever moves, change `regions` with it.
3. Under **Settings > Environment Variables**, add these for Production:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | the transaction pooler string (port 6543) |
   | `DATABASE_CA_CERT` | the certificate text |
   | `APP_ENCRYPTION_KEY` | 32 random bytes in base64 |
   | `CRON_SECRET` | another random value, 32 characters or more |
   | `WEB_URL` | the address of the app, `https://...` |

   Optional: `MAIL_DRIVER=smtp` with `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `MAIL_FROM` for email; `SLACK_DRIVER=http` for Slack; `STATUS_PAGE_NOTICE` for a banner. All are explained in [web/.env.example](../web/.env.example).

   Do not give Preview deployments the production `DATABASE_URL`: they are built from any branch.
4. Deploy, then open `/api/health`. It should answer with `ok`.

If **Deployment Protection** covers production, Supabase cannot reach the app. The default setting protects previews only.

## 3. Scheduled checks

1. In Supabase, enable the extensions `pg_cron` and `pg_net` (**Database > Extensions**).
2. In **Integrations > Vault**, add `statuswatch_cron_secret` (the `CRON_SECRET` value) and `statuswatch_app_url` (the address, no slash at the end).
3. Paste [web/db/supabase-cron.sql](../web/db/supabase-cron.sql) into the SQL editor and run it.
4. Add a monitor in the app. Within two minutes it should show a result. If it does not, the queries at the end of that file show whether the cron ran and what the app answered.

## 4. Demo data (optional)

In `web/.env.hosted.local`, set `DEMO_SEED_IN_PRODUCTION=true` and `DEMO_OWNER_PASSWORD` (16 characters or more), then:

```powershell
npx tsx --env-file=.env.hosted.local --conditions=react-server scripts/seed-demo.ts
```

Its 90 days of history are simulated. Set `STATUS_PAGE_NOTICE` to say so to visitors.

## Later

- **Updating:** run the migration command from step 1.5 before deploying a version with new files in `web/db/migrations`.
- **Changing `CRON_SECRET`:** change it in Vercel, redeploy, then in Vault. Checks pause in between.
- **Changing `APP_ENCRYPTION_KEY`** makes saved alert channels unreadable; they have to be added again.
- **After the first week,** look at Vercel's usage page (active CPU, memory) and Supabase's database size.
- **Backups:** the Free plan has none. `pg_dump --schema=statuswatch` with the session pooler string makes one.

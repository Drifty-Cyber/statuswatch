-- Schedules Statuswatch from Supabase. Run once in the Supabase SQL editor, after `npm run db:migrate`.
--
-- Before running it:
--   1. Integrations > Cron and Database > Extensions: enable pg_cron and pg_net.
--   2. Integrations > Vault: add two secrets
--        statuswatch_cron_secret  the same value as CRON_SECRET in Vercel
--        statuswatch_app_url      the deployed address, for example https://your-app.vercel.app (no slash at the end)
--   3. If DB_SCHEMA is not "statuswatch", replace it below (statuswatch.tick_needed and the function's schema).
--
-- The secrets are read from Vault at run time, so they never appear in this file or in cron.job.
-- Running this again is safe: a job with the same name is replaced.

CREATE OR REPLACE FUNCTION statuswatch.call_job(job text) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  app_url text := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'statuswatch_app_url');
  secret text := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'statuswatch_cron_secret');
BEGIN
  IF app_url IS NULL OR secret IS NULL THEN
    RAISE EXCEPTION 'Add statuswatch_app_url and statuswatch_cron_secret to Vault first.';
  END IF;
  -- The secret must only ever travel over TLS.
  IF app_url NOT LIKE 'https://%' THEN
    RAISE EXCEPTION 'statuswatch_app_url must start with https://';
  END IF;
  PERFORM net.http_post(
    url := rtrim(app_url, '/') || '/api/cron/' || job,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || secret),
    timeout_milliseconds := 10000
  );
END $$;

REVOKE ALL ON FUNCTION statuswatch.call_job(text) FROM PUBLIC;

-- Every minute, and only when something is due: with no active monitors no function is invoked.
SELECT cron.schedule('statuswatch-tick', '* * * * *', $$SELECT statuswatch.call_job('tick') WHERE statuswatch.tick_needed()$$);
SELECT cron.schedule('statuswatch-rollups', '2 * * * *', $$SELECT statuswatch.call_job('rollups')$$);
SELECT cron.schedule('statuswatch-prune', '17 3 * * *', $$SELECT statuswatch.call_job('prune')$$);

-- pg_cron keeps every run forever; a job per minute is 43,000 rows a month. Only this app's rows are removed.
SELECT cron.schedule('statuswatch-cron-history', '41 3 * * *', $$
  DELETE FROM cron.job_run_details WHERE end_time < now() - interval '3 days'
    AND jobid IN (SELECT jobid FROM cron.job WHERE jobname LIKE 'statuswatch-%')$$);

-- To check:  SELECT jobname, schedule, active FROM cron.job WHERE jobname LIKE 'statuswatch-%';
--            SELECT status, return_message, start_time FROM cron.job_run_details ORDER BY start_time DESC LIMIT 5;
--            SELECT status_code, error_msg, created FROM net._http_response ORDER BY created DESC LIMIT 5;   (202 is right)
-- To stop:   SELECT cron.unschedule(jobname) FROM cron.job WHERE jobname LIKE 'statuswatch-%';

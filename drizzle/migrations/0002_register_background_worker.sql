-- Register the minute worker that advances extraction, sender, and verifier jobs.
-- The cron task reads its endpoint and bearer secret from Supabase Vault at runtime.
-- Create these two Vault secrets after applying this migration:
--   emailshop_app_url     = https://YOUR-PUBLISHED-APP-DOMAIN
--   emailshop_cron_secret = the same value as the Lovable LOVABLE_CRON_SECRET environment secret

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_job_id bigint;
BEGIN
  SELECT jobid
    INTO v_job_id
    FROM cron.job
   WHERE jobname = 'emailshop-background-worker'
   LIMIT 1;

  IF v_job_id IS NULL THEN
    SELECT cron.schedule(
      'emailshop-background-worker',
      '* * * * *',
      $worker$
        DO $invoke$
        DECLARE
          v_app_url text;
          v_cron_secret text;
        BEGIN
          SELECT decrypted_secret INTO v_app_url
            FROM vault.decrypted_secrets
           WHERE name = 'emailshop_app_url'
           ORDER BY created_at DESC
           LIMIT 1;

          SELECT decrypted_secret INTO v_cron_secret
            FROM vault.decrypted_secrets
           WHERE name = 'emailshop_cron_secret'
           ORDER BY created_at DESC
           LIMIT 1;

          IF v_app_url IS NOT NULL AND length(trim(v_app_url)) > 0
             AND v_cron_secret IS NOT NULL AND length(trim(v_cron_secret)) > 0 THEN
            PERFORM net.http_post(
              url := regexp_replace(v_app_url, '/+$', '') || '/api/public/jobs/process',
              headers := jsonb_build_object(
                'Content-Type', 'application/json',
                'Authorization', 'Bearer ' || v_cron_secret
              ),
              body := '{}'::jsonb,
              timeout_milliseconds := 25000
            );
          END IF;
        END
        $invoke$;
      $worker$
    ) INTO v_job_id;
  END IF;

  UPDATE public.extraction_worker
     SET schedule_id = v_job_id
   WHERE id = 1;

  -- Stay idle until a real job is queued; the app activates this schedule.
  PERFORM cron.alter_job(v_job_id, active := false);
END
$$;

CREATE OR REPLACE FUNCTION public.set_extraction_worker(p_active boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, cron
AS $$
DECLARE
  v_id bigint;
BEGIN
  SELECT schedule_id INTO v_id
    FROM public.extraction_worker
   WHERE id = 1;

  IF v_id IS NULL THEN
    RAISE EXCEPTION 'Background worker cron job is not registered. Apply migration 0002_register_background_worker.sql.';
  END IF;

  PERFORM cron.alter_job(v_id, active := p_active);
END
$$;

REVOKE EXECUTE ON FUNCTION public.set_extraction_worker(boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_extraction_worker(boolean)
  TO service_role;

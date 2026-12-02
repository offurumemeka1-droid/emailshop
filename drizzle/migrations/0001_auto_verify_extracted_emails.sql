ALTER TABLE public.extraction_jobs ADD COLUMN IF NOT EXISTS auto_verify boolean NOT NULL DEFAULT true;
ALTER TABLE public.extraction_emails
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT '';

DROP FUNCTION IF EXISTS public.record_extraction_page(bigint, boolean, text[], integer, text[]);
CREATE FUNCTION public.record_extraction_page(
  p_page_id bigint, p_ok boolean, p_emails text[], p_blocked integer, p_links text[],
  p_statuses text[], p_reasons text[])
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE v public.extraction_pages;
BEGIN
  UPDATE public.extraction_pages SET status = CASE WHEN p_ok THEN 'done' ELSE 'failed' END
   WHERE id = p_page_id RETURNING * INTO v;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.extraction_emails (job_id, email, source_url, country, status, reason)
  SELECT v.job_id, lower(t.e), v.url, v.country,
         CASE WHEN t.s IN ('valid', 'risky', 'invalid') THEN t.s ELSE 'unknown' END,
         coalesce(t.r, '')
    FROM unnest(p_emails, coalesce(p_statuses, '{}'::text[]), coalesce(p_reasons, '{}'::text[])) AS t(e, s, r)
   WHERE t.e IS NOT NULL
     AND t.e !~* '@((gmail|googlemail|msn)\.com|(outlook|hotmail|live)\.[a-z.]+)$'
  ON CONFLICT (job_id, email) DO NOTHING;

  IF v.depth = 0 THEN
    INSERT INTO public.extraction_pages (job_id, url, host, country, depth)
    SELECT v.job_id, l, v.host, v.country, 1 FROM unnest(p_links) AS l
    ON CONFLICT (job_id, url) DO NOTHING;
  END IF;

  UPDATE public.extraction_jobs SET skipped = skipped + p_blocked, updated_at = now() WHERE id = v.job_id;
END $function$;
REVOKE ALL ON FUNCTION public.record_extraction_page(bigint, boolean, text[], integer, text[], text[], text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_extraction_page(bigint, boolean, text[], integer, text[], text[], text[]) TO service_role;

DROP FUNCTION IF EXISTS public.extraction_job_summaries(uuid);
CREATE FUNCTION public.extraction_job_summaries(p_owner uuid)
 RETURNS TABLE(id uuid, keyword text, place_label text, status text, created_at timestamp with time zone, countries_total integer, countries_done integer, sites_found bigint, pages_left bigint, emails_found bigint, skipped integer, note text, auto_verify boolean, valid_count bigint, risky_count bigint, invalid_count bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT j.id, j.keyword, j.place_label, j.status, j.created_at,
    cardinality(j.countries), j.countries_done,
    (SELECT count(*) FROM public.extraction_pages p WHERE p.job_id = j.id AND p.depth = 0),
    (SELECT count(*) FROM public.extraction_pages p WHERE p.job_id = j.id AND p.status IN ('pending', 'claimed')),
    e.total, j.skipped, j.note, j.auto_verify, e.valid, e.risky, e.invalid
  FROM public.extraction_jobs j
  CROSS JOIN LATERAL (
    SELECT count(*) AS total,
           count(*) FILTER (WHERE x.status = 'valid') AS valid,
           count(*) FILTER (WHERE x.status = 'risky') AS risky,
           count(*) FILTER (WHERE x.status = 'invalid') AS invalid
      FROM public.extraction_emails x WHERE x.job_id = j.id
  ) e
  WHERE j.owner_key = p_owner
  ORDER BY j.created_at DESC LIMIT 50;
$function$;
REVOKE ALL ON FUNCTION public.extraction_job_summaries(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.extraction_job_summaries(uuid) TO service_role;
CREATE TABLE public.extraction_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key uuid NOT NULL,
  keyword text NOT NULL,
  place_label text NOT NULL,
  countries text[] NOT NULL,
  countries_done integer NOT NULL DEFAULT 0,
  sites_per_country integer NOT NULL DEFAULT 10,
  status text NOT NULL DEFAULT 'running',
  skipped integer NOT NULL DEFAULT 0,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX extraction_jobs_owner_idx ON public.extraction_jobs (owner_key, created_at DESC);
CREATE INDEX extraction_jobs_status_idx ON public.extraction_jobs (status);

CREATE TABLE public.extraction_pages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES public.extraction_jobs(id) ON DELETE CASCADE,
  url text NOT NULL,
  host text NOT NULL,
  country text NOT NULL,
  depth smallint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending',
  claimed_at timestamptz,
  UNIQUE (job_id, url)
);
CREATE INDEX extraction_pages_job_status_idx ON public.extraction_pages (job_id, status);
CREATE INDEX extraction_pages_status_idx ON public.extraction_pages (status, id);

CREATE TABLE public.extraction_emails (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES public.extraction_jobs(id) ON DELETE CASCADE,
  email text NOT NULL,
  source_url text NOT NULL,
  country text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, email)
);

CREATE TABLE public.extraction_worker (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  schedule_id bigint
);
INSERT INTO public.extraction_worker (id) VALUES (1);

GRANT ALL ON public.extraction_jobs, public.extraction_pages, public.extraction_emails, public.extraction_worker TO service_role;

ALTER TABLE public.extraction_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.extraction_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.extraction_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.extraction_worker ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION public.claim_extraction_search()
RETURNS TABLE (job_id uuid, keyword text, country text, per_country integer)
LANGUAGE plpgsql SET search_path = public AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  UPDATE public.extraction_jobs j
     SET countries_done = j.countries_done + 1, updated_at = now()
   WHERE j.id = (
     SELECT c.id FROM public.extraction_jobs c
      WHERE c.status = 'running' AND c.countries_done < cardinality(c.countries)
      ORDER BY c.updated_at LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING j.id, j.keyword, j.countries[j.countries_done], j.sites_per_country;
END $$;

CREATE FUNCTION public.claim_extraction_pages(p_limit integer)
RETURNS SETOF public.extraction_pages
LANGUAGE sql SET search_path = public AS $$
  UPDATE public.extraction_pages p SET status = 'claimed', claimed_at = now()
   WHERE p.id IN (
     SELECT c.id FROM public.extraction_pages c
       JOIN public.extraction_jobs j ON j.id = c.job_id
      WHERE j.status = 'running'
        AND (c.status = 'pending' OR (c.status = 'claimed' AND c.claimed_at < now() - interval '2 minutes'))
      ORDER BY c.id LIMIT p_limit FOR UPDATE OF c SKIP LOCKED)
  RETURNING p.*;
$$;

CREATE FUNCTION public.record_extraction_page(p_page_id bigint, p_ok boolean, p_emails text[], p_blocked integer, p_links text[])
RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v public.extraction_pages;
BEGIN
  UPDATE public.extraction_pages SET status = CASE WHEN p_ok THEN 'done' ELSE 'failed' END
   WHERE id = p_page_id RETURNING * INTO v;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.extraction_emails (job_id, email, source_url, country)
  SELECT v.job_id, lower(e), v.url, v.country FROM unnest(p_emails) AS e
   WHERE e !~* '@((gmail|googlemail|msn)\.com|(outlook|hotmail|live)\.[a-z.]+)$'
  ON CONFLICT (job_id, email) DO NOTHING;

  IF v.depth = 0 THEN
    INSERT INTO public.extraction_pages (job_id, url, host, country, depth)
    SELECT v.job_id, l, v.host, v.country, 1 FROM unnest(p_links) AS l
    ON CONFLICT (job_id, url) DO NOTHING;
  END IF;

  UPDATE public.extraction_jobs SET skipped = skipped + p_blocked, updated_at = now() WHERE id = v.job_id;
END $$;

CREATE FUNCTION public.record_extraction_sites(p_job uuid, p_country text, p_urls text[], p_hosts text[], p_note text)
RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  INSERT INTO public.extraction_pages (job_id, url, host, country, depth)
  SELECT p_job, u.url, u.host, p_country, 0 FROM unnest(p_urls, p_hosts) AS u(url, host)
   WHERE NOT EXISTS (SELECT 1 FROM public.extraction_pages x WHERE x.job_id = p_job AND x.host = u.host)
  ON CONFLICT (job_id, url) DO NOTHING;
  UPDATE public.extraction_jobs SET updated_at = now(), note = coalesce(p_note, note) WHERE id = p_job;
END $$;

CREATE FUNCTION public.finish_extraction_jobs()
RETURNS integer LANGUAGE plpgsql SET search_path = public AS $$
DECLARE n integer;
BEGIN
  UPDATE public.extraction_jobs j SET status = 'done', finished_at = now()
   WHERE j.status = 'running'
     AND j.countries_done >= cardinality(j.countries)
     AND j.updated_at < now() - interval '20 seconds'
     AND NOT EXISTS (SELECT 1 FROM public.extraction_pages p WHERE p.job_id = j.id AND p.status IN ('pending', 'claimed'));
  SELECT count(*) INTO n FROM public.extraction_jobs WHERE status = 'running';
  RETURN n;
END $$;

CREATE FUNCTION public.extraction_job_summaries(p_owner uuid)
RETURNS TABLE (id uuid, keyword text, place_label text, status text, created_at timestamptz,
  countries_total integer, countries_done integer, sites_found bigint, pages_left bigint,
  emails_found bigint, skipped integer, note text)
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT j.id, j.keyword, j.place_label, j.status, j.created_at,
    cardinality(j.countries), j.countries_done,
    (SELECT count(*) FROM public.extraction_pages p WHERE p.job_id = j.id AND p.depth = 0),
    (SELECT count(*) FROM public.extraction_pages p WHERE p.job_id = j.id AND p.status IN ('pending', 'claimed')),
    (SELECT count(*) FROM public.extraction_emails e WHERE e.job_id = j.id),
    j.skipped, j.note
  FROM public.extraction_jobs j WHERE j.owner_key = p_owner
  ORDER BY j.created_at DESC LIMIT 50;
$$;

CREATE FUNCTION public.set_extraction_worker(p_active boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id bigint;
BEGIN
  SELECT schedule_id INTO v_id FROM public.extraction_worker WHERE id = 1;
  IF v_id IS NOT NULL THEN
    PERFORM cron.alter_job(v_id, active := p_active);
  END IF;
END $$;

REVOKE EXECUTE ON FUNCTION public.claim_extraction_search(), public.claim_extraction_pages(integer),
  public.record_extraction_page(bigint, boolean, text[], integer, text[]),
  public.record_extraction_sites(uuid, text, text[], text[], text),
  public.finish_extraction_jobs(), public.extraction_job_summaries(uuid),
  public.set_extraction_worker(boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_extraction_search(), public.claim_extraction_pages(integer),
  public.record_extraction_page(bigint, boolean, text[], integer, text[]),
  public.record_extraction_sites(uuid, text, text[], text[], text),
  public.finish_extraction_jobs(), public.extraction_job_summaries(uuid),
  public.set_extraction_worker(boolean) TO service_role;
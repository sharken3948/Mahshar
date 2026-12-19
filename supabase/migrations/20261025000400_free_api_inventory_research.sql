-- Durable catalog leads and resumable official permission evidence.
-- Existing marketplace listings, purchases and payment functions are untouched.
ALTER TABLE public.free_api_source_seen DROP CONSTRAINT free_api_source_seen_source_type_check;
ALTER TABLE public.free_api_source_seen ADD CONSTRAINT free_api_source_seen_source_type_check
  CHECK (source_type IN ('apis_guru','public_apis','github_search','provider_docs','historical','historical_listing'));
ALTER TABLE public.free_api_source_seen DROP CONSTRAINT free_api_source_seen_outcome_check;
ALTER TABLE public.free_api_source_seen ADD CONSTRAINT free_api_source_seen_outcome_check
  CHECK (outcome IN ('collected','processing','retry_scheduled','resolved','unusable','duplicate'));
ALTER TABLE public.free_api_source_seen
  ADD COLUMN description text NOT NULL DEFAULT '',
  ADD COLUMN auth_type text NOT NULL DEFAULT 'unknown' CHECK (auth_type IN ('public','required','unknown')),
  ADD COLUMN https_status text NOT NULL DEFAULT 'unknown' CHECK (https_status IN ('yes','no','unknown')),
  ADD COLUMN entry_payload jsonb CHECK (entry_payload IS NULL OR
    (jsonb_typeof(entry_payload)='object' AND octet_length(entry_payload::text)<=8192)),
  ADD COLUMN collected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ADD COLUMN last_attempt_at timestamptz,
  ADD COLUMN next_attempt_at timestamptz,
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 1000000);
CREATE INDEX free_api_source_due ON public.free_api_source_seen(outcome,next_attempt_at,collected_at)
  WHERE outcome IN ('collected','processing','retry_scheduled');

ALTER TABLE public.free_api_candidates
  ADD COLUMN permission_research jsonb NOT NULL DEFAULT '{"pages":[]}'::jsonb
    CHECK (jsonb_typeof(permission_research)='object' AND octet_length(permission_research::text)<=262144),
  ADD COLUMN permission_next_research_at timestamptz,
  ADD COLUMN permission_researched_at timestamptz,
  ADD COLUMN free_tier_evidence_url text;
CREATE INDEX free_api_permission_due ON public.free_api_candidates(permission_next_research_at)
  WHERE permission_next_research_at IS NOT NULL AND permission_status<>'ALLOWED';

-- One bounded collection step can persist a full 100-entry catalog slice.
-- Preserve the existing checkpoint transaction and all other counter bounds.
CREATE OR REPLACE FUNCTION public.free_api_advance(p_run_id uuid,p_expected_cursor jsonb,p_cursor jsonb,p_activity text,
  p_processed integer,p_discovered integer,p_rejected integer,p_qualified integer,p_published integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.free_api_control;
BEGIN
  SELECT * INTO c FROM public.free_api_control WHERE id=1 FOR UPDATE;
  IF c.desired_state<>'running' OR c.current_run_id IS DISTINCT FROM p_run_id THEN RETURN false; END IF;
  IF c.source_cursor IS DISTINCT FROM p_expected_cursor THEN RETURN false; END IF;
  IF p_cursor IS NULL OR octet_length(p_cursor::text)>256 OR
    p_processed NOT BETWEEN 0 AND 10 OR p_discovered NOT BETWEEN 0 AND 500 OR
    p_rejected NOT BETWEEN 0 AND 10 OR p_qualified NOT BETWEEN 0 AND 10 OR
    p_published NOT BETWEEN 0 AND 10 THEN RAISE EXCEPTION 'free_api_invalid_checkpoint'; END IF;
  UPDATE public.free_api_control SET source_cursor=p_cursor,updated_at=clock_timestamp() WHERE id=1;
  UPDATE public.free_api_runs SET status='running',heartbeat_at=clock_timestamp(),activity=left(p_activity,200),
    processed_count=processed_count+p_processed,discovered_count=discovered_count+p_discovered,
    rejected_count=rejected_count+p_rejected,qualified_count=qualified_count+p_qualified,
    published_count=published_count+p_published WHERE id=p_run_id AND status IN ('queued','running');
  RETURN FOUND;
END $$;

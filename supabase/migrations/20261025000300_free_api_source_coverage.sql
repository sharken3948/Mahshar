-- Independent, bounded discovery cache and source history. No marketplace rows change.
ALTER TABLE public.free_api_candidates DROP CONSTRAINT free_api_candidates_source_type_check;
ALTER TABLE public.free_api_candidates ADD CONSTRAINT free_api_candidates_source_type_check
  CHECK (source_type IN ('apis_guru','historical','historical_listing','public_apis','github_search','provider_docs'));

CREATE TABLE public.free_api_source_snapshots (
  source_key text PRIMARY KEY CHECK (length(source_key) BETWEEN 1 AND 160),
  entries jsonb NOT NULL CHECK (jsonb_typeof(entries)='array' AND octet_length(entries::text)<=1048576),
  fetched_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.free_api_source_seen (
  source_type text NOT NULL CHECK (source_type IN ('apis_guru','public_apis','github_search','provider_docs')),
  source_key text NOT NULL CHECK (length(source_key) BETWEEN 1 AND 2048),
  outcome text NOT NULL CHECK (outcome IN ('resolved','unusable','duplicate')),
  lead_name text,
  provider text,
  documentation_url text,
  provenance_url text,
  reason_code text,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(source_type,source_key)
);
CREATE INDEX free_api_source_seen_recent ON public.free_api_source_seen(source_type,checked_at DESC);

ALTER TABLE public.free_api_source_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_source_seen ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.free_api_source_snapshots,public.free_api_source_seen FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.free_api_source_snapshots,public.free_api_source_seen TO service_role;

-- Historical inactive discovery listings may seed inventory research, while
-- the selected-batch publication gate still treats every listing as a duplicate.
CREATE FUNCTION public.free_api_existing_only_historical(p_endpoint text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT EXISTS(SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=p_endpoint)
    AND NOT EXISTS(SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=p_endpoint
      AND (l.source IS DISTINCT FROM 'discovery' OR l.is_active IS DISTINCT FROM false))
$$;
REVOKE ALL ON FUNCTION public.free_api_existing_only_historical(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_api_existing_only_historical(text) TO service_role;

-- REVIEWED LOCAL MIGRATION ONLY. Never apply this destructive replacement to Production.
-- Worker-owned pipeline objects are removed with RESTRICT. Shared products, history,
-- balances, sessions, outreach and payment objects are never deleted or updated.
BEGIN;

-- Published-listing provenance is historical evidence, not disposable pipeline data.
-- Stop the entire transaction if old Worker rows refer to Marketplace products.
DO $$
DECLARE t text; linked boolean;
BEGIN
  IF EXISTS(SELECT 1 FROM public.api_listings WHERE source='free-worker')
  THEN RAISE EXCEPTION 'Historical Worker Marketplace products exist. Separate dependency review required.'; END IF;
  FOREACH t IN ARRAY ARRAY['free_api_candidates','free_api_batch_items','free_api_verification_tests','free_api_admin_verification_tests'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('SELECT EXISTS(SELECT 1 FROM public.%I WHERE listing_id IS NOT NULL)',t) INTO linked;
      IF linked THEN RAISE EXCEPTION 'Historical listing references in %. Separate dependency review required.',t; END IF;
    END IF;
  END LOOP;
END $$;

-- These two triggers were installed solely by the retired Worker publisher.
DROP TRIGGER IF EXISTS free_api_listing_collision_insert ON public.api_listings;
DROP TRIGGER IF EXISTS free_api_listing_collision_endpoint ON public.api_listings;
DO $$
DECLARE f record;
  owned text[] := ARRAY['free_api_activate','free_api_advance','free_api_charge_budget',
    'free_api_claim_batch_item','free_api_claim_verification','free_api_create_batch',
    'free_api_existing_endpoint','free_api_existing_endpoints','free_api_existing_only_historical',
    'free_api_finish_batch','free_api_finish_batch_item','free_api_listing_collision_guard',
    'free_api_manage','free_api_mark_verified','free_api_publish','free_api_record_verification',
    'free_api_register_grant','free_api_reserve_budget','free_api_retry_batch_item',
    'free_api_revoke_grant','free_api_start','free_api_stop'];
BEGIN
  IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND NOT p.proname=ANY(owned)
      AND (p.proname LIKE 'free\_api\_%' ESCAPE '\' OR p.prosrc ~ '\mfree_api_'))
  THEN RAISE EXCEPTION 'Unreviewed function dependency on retired Worker. Separate review required.'; END IF;
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname=ANY(owned)
  LOOP EXECUTE 'DROP FUNCTION ' || f.signature || ' RESTRICT'; END LOOP;
END $$;
DROP TABLE IF EXISTS public.free_api_control,public.free_api_runs,public.free_api_candidates,
  public.free_api_events,public.free_api_grants,public.free_api_budget,
  public.free_api_batches,public.free_api_batch_items,public.free_api_verification_tests,
  public.free_api_admin_verification_tests,public.free_api_source_snapshots,
  public.free_api_source_seen,public.free_api_budget_reservations,public.free_api_budget_pauses RESTRICT;
DROP INDEX IF EXISTS public.free_api_listing_endpoint_lookup;

CREATE TABLE public.free_worker_state (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id=1),
  status text NOT NULL DEFAULT 'stopped' CHECK(status IN ('running','stopped','completed')),
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  discovery_done boolean NOT NULL DEFAULT false,
  cooldowns jsonb NOT NULL DEFAULT '{}',
  error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.free_worker_state(id) VALUES (1);
CREATE TABLE public.free_worker_apis (
  id text PRIMARY KEY CHECK(length(id)=64),
  provider_id text NOT NULL,
  name text NOT NULL,
  documentation_url text NOT NULL,
  lead jsonb NOT NULL,
  result jsonb,
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz,
  token uuid,
  lease_until timestamptz,
  claim_generation uuid,
  last_generation uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX free_worker_document_identity ON public.free_worker_apis(documentation_url);
CREATE INDEX free_worker_due ON public.free_worker_apis(retry_at,id);
ALTER TABLE public.free_worker_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_worker_apis ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.free_worker_state, public.free_worker_apis FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.free_worker_state,public.free_worker_apis TO service_role;

CREATE FUNCTION public.free_worker_admit(p_leads jsonb) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path=public,pg_temp AS $$
  INSERT INTO public.free_worker_apis(id,provider_id,name,documentation_url,lead)
  SELECT item->>'id',item->>'providerId',item->>'name',item->>'docs',item
    FROM jsonb_array_elements(p_leads) item
  ON CONFLICT DO NOTHING
$$;

CREATE FUNCTION public.free_worker_control(p_action text) RETURNS public.free_worker_state
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE s public.free_worker_state;
BEGIN
  SELECT * INTO s FROM public.free_worker_state WHERE id=1 FOR UPDATE;
  IF p_action NOT IN ('start','stop','resume') THEN RAISE EXCEPTION 'invalid_action'; END IF;
  IF p_action<>'stop' AND s.status='running' THEN RAISE EXCEPTION 'already_running'; END IF;
  UPDATE public.free_worker_state SET status=CASE WHEN p_action='stop' THEN 'stopped' ELSE 'running' END,
    generation=CASE WHEN p_action='stop' THEN generation ELSE gen_random_uuid() END,
    discovery_done=CASE WHEN p_action='start' THEN false ELSE discovery_done END,
    error=NULL,updated_at=clock_timestamp() WHERE id=1 RETURNING * INTO s;
  RETURN s;
END $$;
CREATE FUNCTION public.free_worker_claim(p_generation uuid) RETURNS SETOF public.free_worker_apis
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
  -- Lock the control row so a concurrent Stop fences subsequent claims.
  PERFORM 1 FROM public.free_worker_state WHERE id=1 AND status='running' AND generation=p_generation FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY WITH chosen AS (
    SELECT id FROM public.free_worker_apis
    WHERE (result IS NULL OR retry_at<=clock_timestamp())
      AND last_generation IS DISTINCT FROM p_generation
      AND (token IS NULL OR lease_until<clock_timestamp())
    ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 3
  ) UPDATE public.free_worker_apis a SET token=gen_random_uuid(),lease_until=clock_timestamp()+interval '15 minutes',
    claim_generation=p_generation,attempts=attempts+1,updated_at=clock_timestamp()
    FROM chosen c WHERE a.id=c.id RETURNING a.*;
END $$;
CREATE FUNCTION public.free_worker_save(p_id text,p_token uuid,p_result jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
  UPDATE public.free_worker_apis SET result=p_result,retry_at=(p_result->>'retryAt')::timestamptz,
    last_generation=claim_generation,token=NULL,lease_until=NULL,updated_at=clock_timestamp()
    WHERE id=p_id AND token=p_token;
  RETURN FOUND;
END $$;
CREATE FUNCTION public.free_worker_finish(p_generation uuid,p_cooldowns jsonb,p_error text DEFAULT NULL)
RETURNS public.free_worker_state LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE s public.free_worker_state; remains boolean; retryable boolean; pauses jsonb;
BEGIN
  SELECT * INTO s FROM public.free_worker_state WHERE id=1 FOR UPDATE;
  -- A late in-flight result may extend an external pause, never shorten it.
  SELECT coalesce(jsonb_object_agg(key,value),'{}') INTO pauses FROM (
    SELECT key,max(value) AS value FROM (
      SELECT key,value FROM jsonb_each_text(s.cooldowns)
      UNION ALL SELECT key,value FROM jsonb_each_text(p_cooldowns)
    ) all_pauses GROUP BY key
  ) merged WHERE value::timestamptz>clock_timestamp();
  SELECT EXISTS(SELECT 1 FROM public.free_worker_apis
    WHERE (result IS NULL OR retry_at<=clock_timestamp()) AND last_generation IS DISTINCT FROM p_generation
      AND (token IS NULL OR lease_until<clock_timestamp())) INTO remains;
  SELECT EXISTS(SELECT 1 FROM public.free_worker_apis WHERE retry_at IS NOT NULL OR token IS NOT NULL) INTO retryable;
  UPDATE public.free_worker_state SET cooldowns=pauses,
    status=CASE WHEN generation<>p_generation OR status<>'running' THEN status
      WHEN p_error IS NOT NULL THEN 'stopped' WHEN remains THEN 'running'
      WHEN retryable OR NOT discovery_done THEN 'stopped' ELSE 'completed' END,
    error=CASE WHEN generation=p_generation THEN coalesce(p_error,error) ELSE error END,
    discovery_done=CASE WHEN generation=p_generation AND p_error LIKE 'No discovery%' THEN false ELSE discovery_done END,
    updated_at=clock_timestamp() WHERE id=1 RETURNING * INTO s;
  RETURN s;
END $$;
REVOKE ALL ON FUNCTION public.free_worker_admit(jsonb),public.free_worker_control(text),public.free_worker_claim(uuid),
  public.free_worker_save(text,uuid,jsonb),public.free_worker_finish(uuid,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_worker_admit(jsonb),public.free_worker_control(text),public.free_worker_claim(uuid),
  public.free_worker_save(text,uuid,jsonb),public.free_worker_finish(uuid,jsonb,text) TO service_role;
COMMIT;

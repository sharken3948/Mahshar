-- Additive, Worker-only Phase 1. Apply through the normal deployment process; no shared data writes.
BEGIN;
ALTER TABLE public.free_worker_apis ADD COLUMN removed_at timestamptz, ADD COLUMN removed_by text,
  ADD COLUMN completed_at timestamptz, ADD COLUMN saved_inventory jsonb;
ALTER TABLE public.free_worker_state ADD COLUMN inventory jsonb;
UPDATE public.free_worker_apis SET completed_at=updated_at WHERE result IS NOT NULL AND retry_at IS NULL;
DROP FUNCTION public.free_worker_claim(uuid);
CREATE OR REPLACE FUNCTION public.free_worker_control(p_action text) RETURNS public.free_worker_state
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE s public.free_worker_state;
BEGIN
  SELECT * INTO s FROM public.free_worker_state WHERE id=1 FOR UPDATE;
  IF p_action NOT IN ('start','stop','resume') THEN RAISE EXCEPTION 'invalid_action'; END IF;
  IF p_action<>'stop' AND s.status='running' THEN RAISE EXCEPTION 'already_running'; END IF;
  IF p_action<>'stop' AND EXISTS(SELECT 1 FROM public.free_worker_apis WHERE token IS NOT NULL AND lease_until>clock_timestamp()) THEN RAISE EXCEPTION 'work_in_flight'; END IF;
  UPDATE public.free_worker_state SET status=CASE WHEN p_action='stop' THEN 'stopped' ELSE 'running' END,
    generation=CASE WHEN p_action='stop' THEN generation ELSE gen_random_uuid() END,
    discovery_done=true,
    error=NULL,updated_at=clock_timestamp() WHERE id=1 RETURNING * INTO s;
  RETURN s;
END $$;
CREATE OR REPLACE FUNCTION public.free_worker_claim(p_generation uuid, p_limit integer DEFAULT 3) RETURNS SETOF public.free_worker_apis
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
  -- Lock the control row so a concurrent Stop fences subsequent claims.
  PERFORM 1 FROM public.free_worker_state WHERE id=1 AND status='running' AND generation=p_generation FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY WITH chosen AS (
    SELECT id FROM public.free_worker_apis
    WHERE removed_at IS NULL AND completed_at IS NULL AND (result IS NULL OR retry_at IS NULL OR retry_at<=clock_timestamp())
      AND last_generation IS DISTINCT FROM p_generation
      AND (token IS NULL OR lease_until<clock_timestamp())
    ORDER BY id FOR UPDATE SKIP LOCKED LIMIT greatest(1,least(p_limit,3))
  ) UPDATE public.free_worker_apis a SET token=gen_random_uuid(),lease_until=clock_timestamp()+interval '15 minutes',
    claim_generation=p_generation,attempts=attempts+1,updated_at=clock_timestamp()
    FROM chosen c WHERE a.id=c.id RETURNING a.*;
END $$;
CREATE OR REPLACE FUNCTION public.free_worker_save(p_id text,p_token uuid,p_result jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
  UPDATE public.free_worker_apis SET result=p_result,retry_at=(p_result->>'retryAt')::timestamptz,
    completed_at=CASE WHEN p_result->>'retryAt' IS NULL THEN clock_timestamp() ELSE NULL END,
    last_generation=claim_generation,token=NULL,lease_until=NULL,updated_at=clock_timestamp()
    WHERE id=p_id AND token=p_token;
  RETURN FOUND;
END $$;
CREATE OR REPLACE FUNCTION public.free_worker_finish(p_generation uuid,p_cooldowns jsonb,p_error text DEFAULT NULL)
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
    WHERE removed_at IS NULL AND completed_at IS NULL AND (result IS NULL OR retry_at IS NULL OR retry_at<=clock_timestamp()) AND last_generation IS DISTINCT FROM p_generation
      AND (token IS NULL OR lease_until<clock_timestamp())) INTO remains;
  SELECT EXISTS(SELECT 1 FROM public.free_worker_apis WHERE removed_at IS NULL AND completed_at IS NULL AND (retry_at IS NOT NULL OR token IS NOT NULL)) INTO retryable;
  UPDATE public.free_worker_state SET cooldowns=pauses,
    status=CASE WHEN generation<>p_generation OR status<>'running' THEN status
      WHEN p_error IS NOT NULL THEN 'stopped' WHEN remains THEN 'running'
      WHEN retryable OR NOT discovery_done THEN 'stopped' ELSE 'completed' END,
    error=CASE WHEN generation=p_generation THEN coalesce(p_error,error) ELSE error END,
    updated_at=clock_timestamp() WHERE id=1 RETURNING * INTO s;
  RETURN s;
END $$;

CREATE FUNCTION public.free_worker_release(p_id text,p_token uuid) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path=public,pg_temp AS $$
  UPDATE public.free_worker_apis SET token=NULL,lease_until=NULL WHERE id=p_id AND token=p_token
$$;
-- The offline importer preserves completed evaluation snapshots verbatim, including failures.
-- Re-imports cannot overwrite newer work, tombstones, or existing evidence.
CREATE FUNCTION public.free_worker_import(p_rows jsonb,p_inventory jsonb) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.free_worker_state WHERE id=1 FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.free_worker_state WHERE status='running') THEN RAISE EXCEPTION 'already_running'; END IF;
  INSERT INTO public.free_worker_apis(id,provider_id,name,documentation_url,lead,result,attempts,retry_at,completed_at,saved_inventory)
  SELECT r->'lead'->>'id',r->'lead'->>'providerId',r->'lead'->>'name',r->'lead'->>'docs',r->'lead',
    nullif(r->'result','null'::jsonb),coalesce((r->>'attempts')::integer,0),(r->>'retryAt')::timestamptz,
    CASE WHEN r->'result' IS NOT NULL AND r->'result'<>'null'::jsonb THEN clock_timestamp() END,r->'savedInventory'
  FROM jsonb_array_elements(p_rows) r ON CONFLICT DO NOTHING;
  -- A previously admitted but unprocessed identity may receive its saved evaluation.
  UPDATE public.free_worker_apis a SET lead=r->'lead',result=r->'result',
    attempts=greatest(a.attempts,coalesce((r->>'attempts')::integer,0)),
    retry_at=(r->>'retryAt')::timestamptz,completed_at=clock_timestamp(),saved_inventory=r->'savedInventory'
    FROM jsonb_array_elements(p_rows) r
    WHERE a.id=r->'lead'->>'id' AND a.result IS NULL AND a.token IS NULL AND a.removed_at IS NULL
      AND r->'result' IS NOT NULL AND r->'result'<>'null'::jsonb;
  UPDATE public.free_worker_state SET inventory=p_inventory,discovery_done=true,updated_at=clock_timestamp() WHERE id=1;
END $$;
CREATE FUNCTION public.free_worker_remove(p_ids text[],p_owner text) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE count_removed integer;
BEGIN
  IF p_owner<>'0x540a0027509b1c9aa0a2c5c65491cc97083e16de' THEN RAISE EXCEPTION 'owner_wallet_required'; END IF;
  -- Retain rows and evidence. Suppress endpoint aliases as well as the selected identity.
  WITH selected AS (SELECT id,result->>'endpoint' endpoint FROM public.free_worker_apis
    WHERE id=ANY(p_ids) AND removed_at IS NULL AND result->>'technical'='PASSED'
      AND result->>'freeAccess'='VERIFIED' AND (result->>'termsChecked')::boolean
      AND result->>'permission' IN ('ALLOWED','UNKNOWN','REVIEW_REQUIRED')), changed AS (
  UPDATE public.free_worker_apis a SET removed_at=clock_timestamp(),removed_by=p_owner
    WHERE a.removed_at IS NULL AND EXISTS(SELECT 1 FROM selected s WHERE a.id=s.id OR a.result->>'endpoint'=s.endpoint) RETURNING a.id)
  SELECT count(*) INTO count_removed FROM changed WHERE id=ANY(p_ids);
  RETURN count_removed;
END $$;
REVOKE ALL ON FUNCTION public.free_worker_claim(uuid,integer),public.free_worker_release(text,uuid),
  public.free_worker_import(jsonb,jsonb),public.free_worker_remove(text[],text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_worker_claim(uuid,integer),public.free_worker_release(text,uuid),
  public.free_worker_import(jsonb,jsonb),public.free_worker_remove(text[],text) TO service_role;
CREATE FUNCTION public.free_worker_checkpoint(p_id text,p_token uuid,p_result jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
  UPDATE public.free_worker_apis SET result=p_result,updated_at=clock_timestamp()
    WHERE id=p_id AND token=p_token;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.free_worker_checkpoint(text,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_worker_checkpoint(text,uuid,jsonb) TO service_role;
COMMIT;

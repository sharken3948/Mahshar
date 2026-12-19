-- Worker-only additive discovery checkpoints and duplicate identities. No Marketplace writes.
BEGIN;
ALTER TABLE public.free_worker_state ADD COLUMN discovery jsonb, ADD COLUMN discovery_pending jsonb NOT NULL DEFAULT '[]';
ALTER TABLE public.free_worker_apis ADD COLUMN identity_keys text[] NOT NULL DEFAULT '{}';
-- A documentation portal can describe distinct explicitly identified services.
DROP INDEX public.free_worker_document_identity;
CREATE INDEX free_worker_document_lookup ON public.free_worker_apis(documentation_url);
CREATE FUNCTION public.free_worker_keys(l jsonb,r jsonb DEFAULT NULL) RETURNS text[]
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
  SELECT array_remove(ARRAY[
    'id:'||(l->>'id'),
    'service:'||(l->>'serviceIdentity'),
    'name:'||lower(l->>'providerId')||':'||regexp_replace(lower(regexp_replace(l->>'name','\s+api$','','i')),'[^[:alnum:]]','','g'),
    'doc:'||regexp_replace(regexp_replace(l->>'docs','#[^#]*$',''),'/+$',''),
    'doc:'||regexp_replace(regexp_replace(r->>'docs','#[^#]*$',''),'/+$',''),
    CASE WHEN l->>'docs' ~* '^https://github.com/[^/]+/[^/]+/blob/[^/]+/docs/(readme|index)\.md([?#].*)?$'
      THEN 'repo-doc:'||lower(substring(l->>'docs' from '^https://github.com/([^/]+/[^/]+)/'))||':docs' END,
    'endpoint:'||(r->>'endpoint'),
    CASE WHEN coalesce(r->>'endpoint',l->>'docs') ~ '^https://api\.met\.no/weatherapi/[^/]+/'
      THEN 'service:met.no:'||split_part(regexp_replace(coalesce(r->>'endpoint',l->>'docs'),'^https://api\.met\.no/weatherapi/',''), '/',1) END
  ],NULL) || ARRAY(
    SELECT DISTINCT 'endpoint:'||url FROM (
      SELECT r->>'endpoint' url UNION ALL SELECT jsonb_array_elements_text(coalesce(l->'endpoints','[]'))
    ) endpoints WHERE url IS NOT NULL
  ) || ARRAY(
    -- Documented sample parameters do not create a new service at the same resource.
    -- Root/query-dispatched endpoints have no resource identity here.
    SELECT DISTINCT 'resource:'||regexp_replace(url,'[?#].*$','') FROM (
      SELECT r->>'endpoint' url UNION ALL SELECT jsonb_array_elements_text(coalesce(l->'endpoints','[]'))
    ) endpoints WHERE url ~ '^https://[^/]+/[^?]+' AND url !~ '^https://[^/]+/(api/?)?([?].*)?$'
      AND url !~* '[?&](service|action|method|api|module|function|operation|resource)='
  )
$$;
-- Include every historical alias, failed/excluded row and removal tombstone in admission checks.
UPDATE public.free_worker_apis a SET identity_keys=(
  SELECT array_agg(DISTINCT key) FROM (
    SELECT unnest(public.free_worker_keys(a.lead,a.result)) key
    UNION ALL SELECT unnest(public.free_worker_keys(v->'lead',v->'result'))
      FROM jsonb_array_elements(coalesce(a.saved_inventory->'aliases','[]')) v
    UNION ALL SELECT unnest(public.free_worker_keys(a.saved_inventory->'original'->'lead',a.saved_inventory->'original'->'result'))
  ) keys WHERE key IS NOT NULL);
CREATE INDEX free_worker_identity_keys ON public.free_worker_apis USING gin(identity_keys);
CREATE FUNCTION public.free_worker_set_keys() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE representative text;
BEGIN
  SELECT array_agg(DISTINCT key) INTO NEW.identity_keys FROM (
    SELECT unnest(coalesce(NEW.identity_keys,'{}')||public.free_worker_keys(NEW.lead,NEW.result)) key
    UNION ALL SELECT unnest(public.free_worker_keys(v->'lead',v->'result'))
      FROM jsonb_array_elements(coalesce(NEW.saved_inventory->'aliases','[]')) v
    UNION ALL SELECT unnest(public.free_worker_keys(NEW.saved_inventory->'original'->'lead',NEW.saved_inventory->'original'->'result'))
  ) keys WHERE key IS NOT NULL;
  -- Some catalogues document different resources of the same API. Once the
  -- documented working resource resolves to an existing identity, retain the
  -- evidence as an alias instead of creating a second Ready entry.
  IF NEW.saved_inventory IS NULL AND NEW.result->>'endpoint' IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('free_worker_resource_identity',0));
    SELECT id INTO representative FROM public.free_worker_apis a WHERE a.id<>NEW.id
      AND a.identity_keys && public.free_worker_keys('{}',NEW.result)
      AND a.lead->>'duplicateOf' IS NULL
      AND (coalesce(a.lead->>'serviceIdentity','')='' OR coalesce(NEW.lead->>'serviceIdentity','')=''
        OR a.lead->>'serviceIdentity'=NEW.lead->>'serviceIdentity')
      ORDER BY (a.saved_inventory IS NOT NULL) DESC,a.id LIMIT 1;
    IF representative IS NOT NULL THEN NEW.lead=jsonb_set(NEW.lead,'{duplicateOf}',to_jsonb(representative)); END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER free_worker_identity BEFORE INSERT OR UPDATE OF lead,result,saved_inventory ON public.free_worker_apis
  FOR EACH ROW EXECUTE FUNCTION public.free_worker_set_keys();
CREATE OR REPLACE FUNCTION public.free_worker_admit(p_leads jsonb) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE item jsonb;
BEGIN
  PERFORM 1 FROM public.free_worker_state WHERE id=1 FOR UPDATE;
  FOR item IN SELECT * FROM jsonb_array_elements(p_leads) LOOP
    IF NOT EXISTS(SELECT 1 FROM public.free_worker_apis WHERE identity_keys && public.free_worker_keys(item)
      AND (coalesce(lead->>'serviceIdentity','')='' OR coalesce(item->>'serviceIdentity','')='' OR lead->>'serviceIdentity'=item->>'serviceIdentity' OR id=item->>'id')) THEN
      INSERT INTO public.free_worker_apis(id,provider_id,name,documentation_url,lead)
        VALUES(item->>'id',item->>'providerId',item->>'name',item->>'docs',item) ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
END $$;
-- Source position, pending catalogue metadata and admission commit together.
CREATE FUNCTION public.free_worker_discovery_save(p_generation uuid,p_progress jsonb,p_pending jsonb,p_leads jsonb,p_source text,p_expected jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE before_count integer; after_count integer; stats jsonb;
BEGIN
  PERFORM 1 FROM public.free_worker_state WHERE id=1 AND status='running' AND generation=p_generation AND discovery IS NOT DISTINCT FROM p_expected FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_expected->>'refreshAt' IS NOT NULL AND p_progress->>'refreshAt' IS NULL THEN
    -- A later source pass may retry unfinished work after the real provider pause.
    UPDATE public.free_worker_apis SET last_generation=NULL WHERE completed_at IS NULL AND removed_at IS NULL
      AND retry_at<=clock_timestamp() AND token IS NULL;
  END IF;
  SELECT count(*) INTO before_count FROM public.free_worker_apis;
  PERFORM public.free_worker_admit(p_leads);
  SELECT count(*) INTO after_count FROM public.free_worker_apis;
  IF p_source IS NOT NULL THEN
    stats=p_progress->'stats'->p_source;
    stats=jsonb_set(stats,'{admitted}',to_jsonb(coalesce((stats->>'admitted')::integer,0)+after_count-before_count));
    stats=jsonb_set(stats,'{duplicates}',to_jsonb(coalesce((stats->>'duplicates')::integer,0)+jsonb_array_length(p_leads)-(after_count-before_count)));
    p_progress=jsonb_set(p_progress,ARRAY['stats',p_source],stats);
  END IF;
  UPDATE public.free_worker_state SET discovery=p_progress,discovery_pending=p_pending,
    discovery_done=(p_progress->>'refreshAt' IS NOT NULL),updated_at=clock_timestamp() WHERE id=1;
  RETURN true;
END $$;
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
    discovery=CASE WHEN p_action='start' THEN NULL ELSE discovery END,
    discovery_pending=CASE WHEN p_action='start' THEN '[]'::jsonb ELSE discovery_pending END,
    discovery_done=CASE WHEN p_action='start' THEN false ELSE discovery_done END,
    error=NULL,updated_at=clock_timestamp() WHERE id=1 RETURNING * INTO s;
  -- Do not serialize the pending catalogue into the public control response.
  s.discovery_pending='[]'; RETURN s;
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
      WHEN p_error IS NOT NULL THEN 'stopped' WHEN remains OR NOT discovery_done OR discovery IS NOT NULL THEN 'running'
      WHEN retryable OR NOT discovery_done THEN 'stopped' ELSE 'completed' END,
    error=CASE WHEN generation=p_generation THEN coalesce(p_error,error) ELSE error END,
    updated_at=clock_timestamp() WHERE id=1 RETURNING * INTO s;
  RETURN s;
END $$;

REVOKE ALL ON FUNCTION public.free_worker_keys(jsonb,jsonb),public.free_worker_set_keys(),public.free_worker_discovery_save(uuid,jsonb,jsonb,jsonb,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_worker_keys(jsonb,jsonb),public.free_worker_set_keys(),public.free_worker_discovery_save(uuid,jsonb,jsonb,jsonb,text,jsonb) TO service_role;
COMMIT;

-- Free API Worker only. No existing record is rewritten or removed.
ALTER TABLE public.free_api_candidates
  ADD COLUMN request_contract jsonb,
  ADD COLUMN validation_evidence jsonb;
ALTER TABLE public.free_api_candidates
  ADD CONSTRAINT free_api_request_contract_object CHECK (request_contract IS NULL OR
    (jsonb_typeof(request_contract)='object' AND request_contract->>'method'='GET'
      AND request_contract->>'auth_type'='public' AND request_contract->>'endpoint_url' LIKE 'https://%')),
  ADD CONSTRAINT free_api_validation_evidence_object CHECK
    (validation_evidence IS NULL OR jsonb_typeof(validation_evidence)='object');

-- Match existing proxy delivery limits in both Free Worker verification journals.
ALTER TABLE public.free_api_verification_tests DROP CONSTRAINT free_api_verification_tests_response_size_check;
ALTER TABLE public.free_api_verification_tests ADD CONSTRAINT free_api_verification_tests_response_size_check
  CHECK (response_size BETWEEN 0 AND 4000000);
ALTER TABLE public.free_api_admin_verification_tests DROP CONSTRAINT free_api_admin_verification_tests_response_size_check;
ALTER TABLE public.free_api_admin_verification_tests ADD CONSTRAINT free_api_admin_verification_tests_response_size_check
  CHECK (response_size BETWEEN 1 AND 4000000);

-- Keep URL paths/query values case sensitive; scheme/hostname are normalized by the caller.
CREATE OR REPLACE FUNCTION public.free_api_existing_endpoint(p_endpoint text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT EXISTS(SELECT 1 FROM public.api_listings WHERE endpoint_url=p_endpoint)
$$;
CREATE OR REPLACE FUNCTION public.free_api_existing_only_historical(p_endpoint text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT EXISTS(SELECT 1 FROM public.api_listings l WHERE l.endpoint_url=p_endpoint)
    AND NOT EXISTS(SELECT 1 FROM public.api_listings l WHERE l.endpoint_url=p_endpoint
      AND (l.source IS DISTINCT FROM 'discovery' OR l.is_active IS DISTINCT FROM false))
$$;

-- Preserve owner, nonce, expiry, selection snapshot, verification and activation gates.
-- Bind the retained parameter contract into that same existing snapshot.

CREATE OR REPLACE FUNCTION public.free_api_create_batch(p_wallet text,p_nonce text,p_selection_hash text,
  p_authorization_deadline timestamptz,p_items jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE batch_id uuid; item jsonb; c public.free_api_candidates; count_items integer;
BEGIN
  count_items:=jsonb_array_length(p_items);
  IF p_wallet<>'0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    OR p_nonce !~ '^0x[0-9a-f]{64}$' OR p_selection_hash !~ '^0x[0-9a-f]{64}$'
    OR count_items<1 OR p_authorization_deadline<=clock_timestamp()
    OR p_authorization_deadline>clock_timestamp()+interval '5 minutes'
  THEN RAISE EXCEPTION 'free_api_batch_invalid'; END IF;
  INSERT INTO public.free_api_batches(owner_wallet,authorization_nonce,selection_hash,authorization_deadline)
    VALUES(p_wallet,p_nonce,p_selection_hash,p_authorization_deadline) RETURNING id INTO batch_id;
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    SELECT * INTO c FROM public.free_api_candidates WHERE id=(item->>'id')::uuid FOR UPDATE;
    IF c.id IS NULL OR c.status<>'qualified' OR c.permission_status<>'ALLOWED'
      OR c.permission_reviewed_by<>p_wallet OR c.permission_reviewed_at IS NULL
      OR c.permission_evidence_url IS NULL OR c.permission_evidence IS NULL
      OR c.auth_type<>'public' OR c.free_access_status<>'DOCUMENTED_FREE'
      OR c.technical_status<>'PASSED' OR c.last_test_at IS NULL
      OR c.last_test_at<clock_timestamp()-interval '1 hour'
      OR item->>'method'<>'GET' OR item->>'auth_type'<>'public'
      OR item->>'payment_model'<>'pay-per-call' OR item->>'seller_wallet'<>p_wallet
      OR c.canonical_endpoint IS DISTINCT FROM item->>'canonical_endpoint'
      OR c.endpoint_url IS DISTINCT FROM item->>'endpoint_url'
      OR c.request_contract IS DISTINCT FROM nullif(item->'request_contract','null'::jsonb)
      OR c.name IS DISTINCT FROM item->>'name'
      OR c.description IS DISTINCT FROM item->>'description'
      OR c.price_per_call IS DISTINCT FROM (item->>'price_per_call')::numeric
      OR c.permission_evidence_url IS DISTINCT FROM item->>'permission_evidence_url'
      OR c.permission_evidence IS DISTINCT FROM item->>'permission_evidence'
      OR c.permission_reviewed_at IS DISTINCT FROM (item->>'permission_reviewed_at')::timestamptz
      OR c.last_test_at IS DISTINCT FROM (item->>'last_test_at')::timestamptz
      OR c.listing_id IS DISTINCT FROM (item->>'listing_id')::uuid
      OR EXISTS (SELECT 1 FROM public.api_listings l WHERE l.endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url)
        AND l.id IS DISTINCT FROM c.listing_id)
    THEN RAISE EXCEPTION 'free_api_batch_candidate_changed'; END IF;
    IF c.listing_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.api_listings l
      WHERE l.id=c.listing_id AND l.source='free-worker' AND l.is_active=false
        AND l.endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url) AND lower(l.seller_wallet)=p_wallet
        AND l.name=c.name AND l.description=c.description AND l.price_per_call=c.price_per_call
        AND l.payment_model='pay-per-call' AND l.method='GET' AND l.auth_type='public')
    THEN RAISE EXCEPTION 'free_api_batch_listing_changed'; END IF;
    INSERT INTO public.free_api_batch_items(batch_id,candidate_id,snapshot,listing_id)
      VALUES(batch_id,c.id,item,c.listing_id);
  END LOOP;
  INSERT INTO public.free_api_events(batch_id,event_code,details)
    VALUES(batch_id,'batch_authorized',jsonb_build_object('count',count_items));
  RETURN batch_id;
END $$;

CREATE OR REPLACE FUNCTION public.free_api_publish(p_candidate_id uuid,p_batch_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c public.free_api_candidates; b public.free_api_batches; item public.free_api_batch_items; listing uuid;
BEGIN
  SELECT * INTO b FROM public.free_api_batches WHERE id=p_batch_id FOR UPDATE;
  SELECT * INTO item FROM public.free_api_batch_items WHERE batch_id=p_batch_id AND candidate_id=p_candidate_id FOR UPDATE;
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  IF b.id IS NULL OR item.candidate_id IS NULL OR c.id IS NULL OR b.execution_deadline<=clock_timestamp()
    OR b.status<>'running' OR item.status<>'processing' OR c.status<>'qualified'
    OR c.permission_status<>'ALLOWED' OR c.permission_reviewed_by<>b.owner_wallet
    OR c.auth_type<>'public' OR c.free_access_status<>'DOCUMENTED_FREE'
    OR c.technical_status<>'PASSED' OR c.last_test_at IS NULL
    OR c.last_test_at<clock_timestamp()-interval '1 hour'
    OR c.endpoint_url IS DISTINCT FROM item.snapshot->>'endpoint_url'
    OR c.request_contract IS DISTINCT FROM nullif(item.snapshot->'request_contract','null'::jsonb)
    OR c.canonical_endpoint IS DISTINCT FROM item.snapshot->>'canonical_endpoint'
    OR c.listing_id IS DISTINCT FROM COALESCE(item.listing_id,(item.snapshot->>'listing_id')::uuid)
    OR c.name IS DISTINCT FROM item.snapshot->>'name'
    OR c.description IS DISTINCT FROM item.snapshot->>'description'
    OR c.price_per_call IS DISTINCT FROM (item.snapshot->>'price_per_call')::numeric
    OR c.permission_evidence IS DISTINCT FROM item.snapshot->>'permission_evidence'
    OR c.permission_evidence_url IS DISTINCT FROM item.snapshot->>'permission_evidence_url'
    OR c.permission_reviewed_at IS DISTINCT FROM (item.snapshot->>'permission_reviewed_at')::timestamptz
    OR c.last_test_at IS DISTINCT FROM (item.snapshot->>'last_test_at')::timestamptz
  THEN RAISE EXCEPTION 'free_api_publication_gate'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(c.canonical_endpoint,42));
  IF EXISTS (SELECT 1 FROM public.api_listings l WHERE l.endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url)
    AND l.id IS DISTINCT FROM c.listing_id) THEN RAISE EXCEPTION 'free_api_duplicate_listing'; END IF;
  IF c.listing_id IS NOT NULL THEN
    SELECT id INTO listing FROM public.api_listings WHERE id=c.listing_id AND is_active=false
      AND source='free-worker' AND lower(seller_wallet)=b.owner_wallet AND endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url)
      AND name=c.name AND description=c.description AND price_per_call=c.price_per_call
      AND payment_model='pay-per-call' AND method='GET' AND auth_type='public';
    IF listing IS NULL THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  ELSE
    INSERT INTO public.api_listings(name,description,category,price_per_call,payment_model,
      seller_wallet,auth_type,endpoint_url,method,is_active,source,dynamic_path_supported,path_parameters,query_parameters)
      VALUES(c.name,c.description,'Other',c.price_per_call,'pay-per-call',
        b.owner_wallet,'public',coalesce(c.request_contract->>'endpoint_url',c.endpoint_url),'GET',false,'free-worker',
        coalesce((c.request_contract->>'dynamic_path_supported')::boolean,false),
        nullif(c.request_contract->'path_parameters','null'::jsonb),nullif(c.request_contract->'query_parameters','null'::jsonb)) RETURNING id INTO listing;
    UPDATE public.free_api_candidates SET listing_id=listing,updated_at=clock_timestamp() WHERE id=c.id;
    INSERT INTO public.free_api_events(batch_id,candidate_id,event_code,details)
      VALUES(b.id,c.id,'listing_created',jsonb_build_object('listing_id',listing));
  END IF;
  UPDATE public.free_api_batch_items SET listing_id=listing,updated_at=clock_timestamp()
    WHERE batch_id=b.id AND candidate_id=c.id;
  RETURN listing;
END $$;

CREATE OR REPLACE FUNCTION public.free_api_record_verification(p_batch_id uuid,p_candidate_id uuid,
  p_success boolean,p_result_code text,p_http_status integer,p_response_size integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c public.free_api_candidates; b public.free_api_batches; item public.free_api_batch_items;
BEGIN
  SELECT * INTO b FROM public.free_api_batches WHERE id=p_batch_id FOR UPDATE;
  SELECT * INTO item FROM public.free_api_batch_items WHERE batch_id=p_batch_id AND candidate_id=p_candidate_id FOR UPDATE;
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  IF b.id IS NULL OR item.candidate_id IS NULL OR c.id IS NULL OR b.status<>'running'
    OR b.execution_deadline<=clock_timestamp()
    OR item.status<>'processing' OR item.listing_id IS NULL OR c.listing_id<>item.listing_id
    OR c.permission_status<>'ALLOWED' OR c.permission_reviewed_by<>b.owner_wallet
    OR c.endpoint_url IS DISTINCT FROM item.snapshot->>'endpoint_url'
    OR c.request_contract IS DISTINCT FROM nullif(item.snapshot->'request_contract','null'::jsonb)
    OR c.canonical_endpoint IS DISTINCT FROM item.snapshot->>'canonical_endpoint'
    OR c.listing_id IS DISTINCT FROM item.listing_id
    OR p_result_code !~ '^[a-z0-9_]{1,80}$' OR p_response_size NOT BETWEEN 0 AND 4000000
    OR (p_success AND (p_result_code<>'passed' OR p_response_size=0 OR p_http_status NOT BETWEEN 200 AND 299))
  THEN RAISE EXCEPTION 'free_api_verification_gate'; END IF;
  INSERT INTO public.free_api_verification_tests(batch_id,candidate_id,listing_id,endpoint_url,
    success,result_code,http_status,response_size)
    VALUES(b.id,c.id,c.listing_id,c.endpoint_url,p_success,p_result_code,p_http_status,p_response_size);
  IF p_success THEN
    UPDATE public.api_listings SET verified_at=clock_timestamp() WHERE id=c.listing_id
      AND is_active=false AND source='free-worker' AND lower(seller_wallet)=b.owner_wallet
      AND endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url) AND method='GET' AND auth_type='public'
      AND example_request IS NULL AND expected_status_codes IS NULL AND request_schema IS NULL
      AND body_required IS NULL AND dynamic_path_supported=coalesce((c.request_contract->>'dynamic_path_supported')::boolean,false)
      AND path_parameters IS NOT DISTINCT FROM nullif(c.request_contract->'path_parameters','null'::jsonb)
      AND query_parameters IS NOT DISTINCT FROM nullif(c.request_contract->'query_parameters','null'::jsonb);
    IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  END IF;
  INSERT INTO public.free_api_events(batch_id,candidate_id,event_code,details)
    VALUES(b.id,c.id,CASE WHEN p_success THEN 'listing_test_passed' ELSE 'listing_test_failed' END,
      jsonb_build_object('code',p_result_code,'http_status',p_http_status));
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.free_api_activate(p_candidate_id uuid,p_batch_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c public.free_api_candidates; b public.free_api_batches; item public.free_api_batch_items;
BEGIN
  SELECT * INTO b FROM public.free_api_batches WHERE id=p_batch_id FOR UPDATE;
  SELECT * INTO item FROM public.free_api_batch_items WHERE batch_id=p_batch_id AND candidate_id=p_candidate_id FOR UPDATE;
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  IF b.id IS NULL OR item.candidate_id IS NULL OR c.id IS NULL OR b.status<>'running'
    OR b.execution_deadline<=clock_timestamp()
    OR item.status<>'processing' OR c.status<>'qualified' OR c.listing_id IS NULL
    OR c.permission_status<>'ALLOWED' OR c.permission_reviewed_by<>b.owner_wallet
    OR c.technical_status<>'PASSED' OR c.free_access_status<>'DOCUMENTED_FREE'
    OR c.last_test_at IS NULL OR c.last_test_at<clock_timestamp()-interval '1 hour'
    OR c.endpoint_url IS DISTINCT FROM item.snapshot->>'endpoint_url'
    OR c.request_contract IS DISTINCT FROM nullif(item.snapshot->'request_contract','null'::jsonb)
    OR c.canonical_endpoint IS DISTINCT FROM item.snapshot->>'canonical_endpoint'
    OR c.listing_id IS DISTINCT FROM item.listing_id
    OR c.name IS DISTINCT FROM item.snapshot->>'name'
    OR c.description IS DISTINCT FROM item.snapshot->>'description'
    OR c.price_per_call IS DISTINCT FROM (item.snapshot->>'price_per_call')::numeric
    OR c.permission_evidence IS DISTINCT FROM item.snapshot->>'permission_evidence'
    OR c.permission_evidence_url IS DISTINCT FROM item.snapshot->>'permission_evidence_url'
    OR c.permission_reviewed_at IS DISTINCT FROM (item.snapshot->>'permission_reviewed_at')::timestamptz
    OR c.last_test_at IS DISTINCT FROM (item.snapshot->>'last_test_at')::timestamptz
    OR NOT EXISTS (SELECT 1 FROM public.free_api_verification_tests t
      WHERE t.batch_id=b.id AND t.candidate_id=c.id AND t.listing_id=c.listing_id
        AND t.endpoint_url=c.endpoint_url AND t.success=true
        AND t.tested_at>=clock_timestamp()-interval '1 hour'
        AND t.id=(SELECT max(id) FROM public.free_api_verification_tests
          WHERE batch_id=b.id AND candidate_id=c.id))
  THEN RAISE EXCEPTION 'free_api_activation_gate'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(c.canonical_endpoint,42));
  IF EXISTS (SELECT 1 FROM public.api_listings l WHERE l.endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url)
    AND l.id<>c.listing_id) THEN RAISE EXCEPTION 'free_api_duplicate_listing'; END IF;
  UPDATE public.api_listings SET is_active=true WHERE id=c.listing_id AND is_active=false
    AND lower(seller_wallet)=b.owner_wallet AND source='free-worker' AND endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url)
    AND name=c.name AND description=c.description AND price_per_call=c.price_per_call
    AND payment_model='pay-per-call' AND category='Other'
    AND method='GET' AND auth_type='public' AND verified_at IS NOT NULL
    AND example_request IS NULL AND expected_status_codes IS NULL AND request_schema IS NULL
    AND body_required IS NULL AND dynamic_path_supported=coalesce((c.request_contract->>'dynamic_path_supported')::boolean,false)
    AND path_parameters IS NOT DISTINCT FROM nullif(c.request_contract->'path_parameters','null'::jsonb)
    AND query_parameters IS NOT DISTINCT FROM nullif(c.request_contract->'query_parameters','null'::jsonb);
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  UPDATE public.free_api_candidates SET status='published',updated_at=clock_timestamp() WHERE id=c.id;
  UPDATE public.free_api_batch_items SET status='published',result_code='published',updated_at=clock_timestamp()
    WHERE batch_id=b.id AND candidate_id=c.id;
  INSERT INTO public.free_api_events(batch_id,candidate_id,event_code) VALUES(b.id,c.id,'listing_activated');
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.free_api_existing_endpoint(text),public.free_api_existing_only_historical(text),
  public.free_api_create_batch(text,text,text,timestamptz,jsonb),public.free_api_publish(uuid,uuid),
  public.free_api_record_verification(uuid,uuid,boolean,text,integer,integer),public.free_api_activate(uuid,uuid)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_api_existing_endpoint(text),public.free_api_existing_only_historical(text),
  public.free_api_create_batch(text,text,text,timestamptz,jsonb),public.free_api_publish(uuid,uuid),
  public.free_api_record_verification(uuid,uuid,boolean,text,integer,integer),public.free_api_activate(uuid,uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.free_api_mark_verified(p_candidate_id uuid,p_success boolean,
  p_result_code text,p_http_status integer,p_response_size integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c public.free_api_candidates; tested_at timestamptz;
BEGIN
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  IF c.id IS NULL OR c.listing_id IS NULL OR c.status<>'disabled'
    OR c.permission_status<>'ALLOWED' OR c.free_access_status<>'DOCUMENTED_FREE'
    OR p_success IS NOT TRUE OR p_result_code<>'passed' OR p_http_status NOT BETWEEN 200 AND 299
    OR p_response_size NOT BETWEEN 1 AND 4000000 THEN RAISE EXCEPTION 'free_api_verification_gate'; END IF;
  tested_at:=clock_timestamp();
  INSERT INTO public.free_api_admin_verification_tests(candidate_id,listing_id,endpoint_url,
    result_code,http_status,response_size,tested_at)
    VALUES(c.id,c.listing_id,c.endpoint_url,p_result_code,p_http_status,p_response_size,tested_at);
  UPDATE public.api_listings SET verified_at=tested_at WHERE id=c.listing_id
    AND is_active=false AND source='free-worker' AND endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url)
    AND seller_wallet='0x540a0027509b1c9aa0a2c5c65491cc97083e16de';
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  UPDATE public.free_api_candidates SET last_test_at=tested_at,technical_status='PASSED'
    WHERE id=c.id;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.free_api_manage(p_candidate_id uuid,p_action text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c public.free_api_candidates;
BEGIN
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  IF c.id IS NULL OR c.listing_id IS NULL OR p_action NOT IN ('disable','enable','remove')
    OR c.status='removed' OR (p_action='enable' AND c.status<>'disabled')
    OR (p_action='disable' AND c.status<>'published')
    OR (p_action='remove' AND c.status NOT IN ('published','disabled'))
  THEN RAISE EXCEPTION 'free_api_management_gate'; END IF;
  IF p_action='enable' THEN
    IF c.permission_status<>'ALLOWED' OR c.free_access_status<>'DOCUMENTED_FREE'
      OR c.technical_status<>'PASSED' OR c.last_test_at IS NULL
      OR c.last_test_at<clock_timestamp()-interval '1 hour'
      OR NOT EXISTS (SELECT 1 FROM public.free_api_admin_verification_tests t
        WHERE t.candidate_id=c.id AND t.listing_id=c.listing_id AND t.endpoint_url=c.endpoint_url
          AND t.tested_at=c.last_test_at AND t.tested_at>=clock_timestamp()-interval '1 hour'
          AND t.id=(SELECT max(id) FROM public.free_api_admin_verification_tests
            WHERE candidate_id=c.id)) THEN
      RAISE EXCEPTION 'free_api_enable_requires_test'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(c.canonical_endpoint,42));
    IF EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=c.canonical_endpoint
      AND l.id<>c.listing_id) THEN RAISE EXCEPTION 'free_api_duplicate_listing'; END IF;
  END IF;
  UPDATE public.api_listings SET is_active=(p_action='enable') WHERE id=c.listing_id
    AND lower(seller_wallet)='0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    AND source='free-worker' AND endpoint_url=coalesce(c.request_contract->>'endpoint_url',c.endpoint_url)
    AND (p_action<>'enable' OR (verified_at>=c.last_test_at AND method='GET'
      AND name=c.name AND description=c.description AND price_per_call=c.price_per_call
      AND payment_model='pay-per-call' AND category='Other'
      AND auth_type='public' AND example_request IS NULL AND expected_status_codes IS NULL
      AND request_schema IS NULL AND body_required IS NULL AND dynamic_path_supported=coalesce((c.request_contract->>'dynamic_path_supported')::boolean,false)
      AND path_parameters IS NOT DISTINCT FROM nullif(c.request_contract->'path_parameters','null'::jsonb)
      AND query_parameters IS NOT DISTINCT FROM nullif(c.request_contract->'query_parameters','null'::jsonb)));
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  UPDATE public.free_api_candidates SET status=CASE p_action WHEN 'enable' THEN 'published'
    WHEN 'disable' THEN 'disabled' ELSE 'removed' END,updated_at=clock_timestamp() WHERE id=c.id;
  INSERT INTO public.free_api_events(candidate_id,event_code) VALUES(c.id,'listing_'||p_action||'d');
  RETURN true;
END $$;

-- One-time recovery for the corrected evaluator. Exact previous states remain in audit events.
INSERT INTO public.free_api_events(event_code,details)
SELECT 'pipeline_v2_lead_reconsideration',jsonb_build_object('previous_lead',to_jsonb(l))
FROM public.free_api_source_seen l WHERE
  (l.outcome='retry_scheduled' AND coalesce(l.reason_code,'') NOT LIKE 'free_api_budget_exhausted:%')
  OR (l.outcome='unusable' AND coalesce(l.reason_code,'') ~ 'temporary|network|timeout|upstream_unavailable')
  OR (l.outcome='resolved' AND EXISTS (SELECT 1 FROM public.free_api_candidates c WHERE
    c.source_type=l.source_type AND c.name=l.lead_name AND c.provider=l.provider AND
    c.status IN ('discovered','rejected') AND c.technical_status IN ('FAILED','BLOCKED','UNTESTED')));
UPDATE public.free_api_source_seen l SET outcome='collected',next_attempt_at=NULL
WHERE (l.outcome='retry_scheduled' AND coalesce(l.reason_code,'') NOT LIKE 'free_api_budget_exhausted:%')
  OR (l.outcome='unusable' AND coalesce(l.reason_code,'') ~ 'temporary|network|timeout|upstream_unavailable')
  OR (l.outcome='resolved' AND EXISTS (SELECT 1 FROM public.free_api_candidates c WHERE
    c.source_type=l.source_type AND c.name=l.lead_name AND c.provider=l.provider AND
    c.status IN ('discovered','rejected') AND c.technical_status IN ('FAILED','BLOCKED','UNTESTED')));
INSERT INTO public.free_api_events(candidate_id,event_code,details)
SELECT c.id,'pipeline_v2_terms_reconsideration',jsonb_build_object('previous_permission_research',c.permission_research,
  'previous_permission_status',c.permission_status,'previous_next_research_at',c.permission_next_research_at)
FROM public.free_api_candidates c WHERE c.status IN ('discovered','qualified','rejected') AND c.permission_status<>'ALLOWED';
UPDATE public.free_api_candidates c SET permission_next_research_at=clock_timestamp(),
  permission_research=jsonb_set(coalesce(c.permission_research,'{"pages":[]}'::jsonb),'{pages}',
    coalesce((SELECT jsonb_agg(jsonb_set(page,'{status}','"pending"'::jsonb))
      FROM jsonb_array_elements(coalesce(c.permission_research->'pages','[]'::jsonb)) page),'[]'::jsonb))
WHERE c.status IN ('discovered','qualified','rejected') AND c.permission_status<>'ALLOWED';
REVOKE ALL ON FUNCTION public.free_api_mark_verified(uuid,boolean,text,integer,integer),public.free_api_manage(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_api_mark_verified(uuid,boolean,text,integer,integer),public.free_api_manage(uuid,text) TO service_role;

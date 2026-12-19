-- Final V1 publication model. The preceding local V1 migration has never been
-- applied to Production. This migration removes its persistent grant authority.
DROP FUNCTION public.free_api_claim_verification(uuid,uuid);
DROP FUNCTION public.free_api_mark_verified(uuid,timestamptz);
DROP FUNCTION public.free_api_activate(uuid,uuid);
DROP FUNCTION public.free_api_publish(uuid,uuid);
DROP FUNCTION public.free_api_register_grant(text,text,timestamptz,timestamptz,integer,text);
DROP FUNCTION public.free_api_revoke_grant(text,uuid);
DROP TABLE public.free_api_grants;

CREATE INDEX IF NOT EXISTS free_api_listing_endpoint_lookup ON public.api_listings(lower(endpoint_url));
CREATE FUNCTION public.free_api_existing_endpoints(p_endpoints text[])
RETURNS TABLE(endpoint text,existing boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT e.endpoint,EXISTS(SELECT 1 FROM public.api_listings l
    WHERE lower(l.endpoint_url)=e.endpoint)
  FROM (SELECT DISTINCT unnest(p_endpoints) AS endpoint) e
$$;

CREATE TABLE public.free_api_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_wallet text NOT NULL CHECK (owner_wallet='0x540a0027509b1c9aa0a2c5c65491cc97083e16de'),
  authorization_nonce text NOT NULL UNIQUE CHECK (authorization_nonce ~ '^0x[0-9a-f]{64}$'),
  selection_hash text NOT NULL CHECK (selection_hash ~ '^0x[0-9a-f]{64}$'),
  authorization_deadline timestamptz NOT NULL,
  execution_deadline timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '1 hour'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed')),
  workflow_run_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (execution_deadline<=created_at+interval '1 hour 1 minute')
);
CREATE TABLE public.free_api_batch_items (
  batch_id uuid NOT NULL REFERENCES public.free_api_batches(id),
  candidate_id uuid NOT NULL REFERENCES public.free_api_candidates(id),
  snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','retryable','published','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  claimed_at timestamptz,
  listing_id uuid REFERENCES public.api_listings(id),
  result_code text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(batch_id,candidate_id)
);
CREATE INDEX free_api_batch_items_ready ON public.free_api_batch_items(batch_id,status,updated_at);
CREATE UNIQUE INDEX free_api_one_open_candidate_batch ON public.free_api_batch_items(candidate_id)
  WHERE status IN ('pending','processing');
CREATE TABLE public.free_api_verification_tests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  listing_id uuid NOT NULL REFERENCES public.api_listings(id),
  endpoint_url text NOT NULL,
  success boolean NOT NULL,
  result_code text NOT NULL,
  http_status integer,
  response_size integer NOT NULL CHECK (response_size BETWEEN 0 AND 65536),
  tested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(batch_id,candidate_id) REFERENCES public.free_api_batch_items(batch_id,candidate_id)
);
CREATE INDEX free_api_verification_latest ON public.free_api_verification_tests(batch_id,candidate_id,id DESC);
CREATE TABLE public.free_api_admin_verification_tests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  candidate_id uuid NOT NULL REFERENCES public.free_api_candidates(id),
  listing_id uuid NOT NULL REFERENCES public.api_listings(id),
  endpoint_url text NOT NULL,
  result_code text NOT NULL CHECK (result_code='passed'),
  http_status integer NOT NULL CHECK (http_status BETWEEN 200 AND 299),
  response_size integer NOT NULL CHECK (response_size BETWEEN 1 AND 65536),
  tested_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX free_api_admin_verification_latest ON public.free_api_admin_verification_tests(candidate_id,id DESC);
ALTER TABLE public.free_api_events ADD COLUMN batch_id uuid REFERENCES public.free_api_batches(id);
ALTER TABLE public.free_api_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_batch_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_verification_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_admin_verification_tests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.free_api_batches,public.free_api_batch_items,public.free_api_verification_tests,
  public.free_api_admin_verification_tests FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.free_api_batches,public.free_api_batch_items,
  public.free_api_verification_tests,public.free_api_admin_verification_tests TO service_role;
REVOKE ALL ON SEQUENCE public.free_api_verification_tests_id_seq,
  public.free_api_admin_verification_tests_id_seq FROM PUBLIC,anon,authenticated;
GRANT USAGE,SELECT ON SEQUENCE public.free_api_verification_tests_id_seq,
  public.free_api_admin_verification_tests_id_seq TO service_role;

-- Serialize manual listing creation and Free publication for the same endpoint.
-- Existing manual-to-manual duplicates and existing records remain untouched.
CREATE FUNCTION public.free_api_listing_collision_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE endpoint text;
BEGIN
  endpoint:=lower(NEW.endpoint_url);
  PERFORM pg_advisory_xact_lock(hashtextextended(endpoint,42));
  IF NEW.source='free-worker' THEN
    IF EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=endpoint AND l.id<>NEW.id)
    THEN RAISE EXCEPTION 'free_api_duplicate_listing'; END IF;
  ELSIF EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=endpoint
    AND l.source='free-worker' AND l.id<>NEW.id AND (l.is_active OR EXISTS
      (SELECT 1 FROM public.free_api_batch_items bi WHERE bi.listing_id=l.id AND bi.status='processing'))) THEN
    RAISE EXCEPTION 'free_api_duplicate_listing';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER free_api_listing_collision_insert BEFORE INSERT ON public.api_listings
  FOR EACH ROW EXECUTE FUNCTION public.free_api_listing_collision_guard();
CREATE TRIGGER free_api_listing_collision_endpoint BEFORE UPDATE OF endpoint_url ON public.api_listings
  FOR EACH ROW WHEN (OLD.endpoint_url IS DISTINCT FROM NEW.endpoint_url)
  EXECUTE FUNCTION public.free_api_listing_collision_guard();

CREATE FUNCTION public.free_api_create_batch(p_wallet text,p_nonce text,p_selection_hash text,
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
      OR c.name IS DISTINCT FROM item->>'name'
      OR c.description IS DISTINCT FROM item->>'description'
      OR c.price_per_call IS DISTINCT FROM (item->>'price_per_call')::numeric
      OR c.permission_evidence_url IS DISTINCT FROM item->>'permission_evidence_url'
      OR c.permission_evidence IS DISTINCT FROM item->>'permission_evidence'
      OR c.permission_reviewed_at IS DISTINCT FROM (item->>'permission_reviewed_at')::timestamptz
      OR c.last_test_at IS DISTINCT FROM (item->>'last_test_at')::timestamptz
      OR c.listing_id IS DISTINCT FROM (item->>'listing_id')::uuid
      OR EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=c.canonical_endpoint
        AND l.id IS DISTINCT FROM c.listing_id)
    THEN RAISE EXCEPTION 'free_api_batch_candidate_changed'; END IF;
    IF c.listing_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.api_listings l
      WHERE l.id=c.listing_id AND l.source='free-worker' AND l.is_active=false
        AND l.endpoint_url=c.endpoint_url AND lower(l.seller_wallet)=p_wallet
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

CREATE FUNCTION public.free_api_claim_batch_item(p_batch_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE picked uuid;
BEGIN
  PERFORM 1 FROM public.free_api_batches WHERE id=p_batch_id
    AND status IN ('queued','running') AND execution_deadline>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.free_api_batch_items SET status='failed',result_code='retry_limit',updated_at=clock_timestamp()
    WHERE batch_id=p_batch_id AND status='processing' AND claimed_at<clock_timestamp()-interval '2 minutes'
      AND attempts>=3;
  SELECT candidate_id INTO picked FROM public.free_api_batch_items
    WHERE batch_id=p_batch_id AND (status='pending' OR
      (status='processing' AND claimed_at<clock_timestamp()-interval '2 minutes'))
      AND attempts<3 ORDER BY updated_at,candidate_id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF picked IS NULL THEN RETURN NULL; END IF;
  UPDATE public.free_api_batch_items SET status='processing',attempts=attempts+1,
    claimed_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE batch_id=p_batch_id AND candidate_id=picked;
  UPDATE public.free_api_batches SET status='running',updated_at=clock_timestamp() WHERE id=p_batch_id;
  RETURN picked;
END $$;

CREATE FUNCTION public.free_api_publish(p_candidate_id uuid,p_batch_id uuid) RETURNS uuid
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
  IF EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=c.canonical_endpoint
    AND l.id IS DISTINCT FROM c.listing_id) THEN RAISE EXCEPTION 'free_api_duplicate_listing'; END IF;
  IF c.listing_id IS NOT NULL THEN
    SELECT id INTO listing FROM public.api_listings WHERE id=c.listing_id AND is_active=false
      AND source='free-worker' AND lower(seller_wallet)=b.owner_wallet AND endpoint_url=c.endpoint_url
      AND name=c.name AND description=c.description AND price_per_call=c.price_per_call
      AND payment_model='pay-per-call' AND method='GET' AND auth_type='public';
    IF listing IS NULL THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  ELSE
    INSERT INTO public.api_listings(name,description,category,price_per_call,payment_model,
      seller_wallet,auth_type,endpoint_url,method,is_active,source)
      VALUES(c.name,c.description,'Other',c.price_per_call,'pay-per-call',
        b.owner_wallet,'public',c.endpoint_url,'GET',false,'free-worker') RETURNING id INTO listing;
    UPDATE public.free_api_candidates SET listing_id=listing,updated_at=clock_timestamp() WHERE id=c.id;
    INSERT INTO public.free_api_events(batch_id,candidate_id,event_code,details)
      VALUES(b.id,c.id,'listing_created',jsonb_build_object('listing_id',listing));
  END IF;
  UPDATE public.free_api_batch_items SET listing_id=listing,updated_at=clock_timestamp()
    WHERE batch_id=b.id AND candidate_id=c.id;
  RETURN listing;
END $$;

CREATE FUNCTION public.free_api_record_verification(p_batch_id uuid,p_candidate_id uuid,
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
    OR c.canonical_endpoint IS DISTINCT FROM item.snapshot->>'canonical_endpoint'
    OR c.listing_id IS DISTINCT FROM item.listing_id
    OR p_result_code !~ '^[a-z0-9_]{1,80}$' OR p_response_size NOT BETWEEN 0 AND 65536
    OR (p_success AND (p_result_code<>'passed' OR p_response_size=0 OR p_http_status NOT BETWEEN 200 AND 299))
  THEN RAISE EXCEPTION 'free_api_verification_gate'; END IF;
  INSERT INTO public.free_api_verification_tests(batch_id,candidate_id,listing_id,endpoint_url,
    success,result_code,http_status,response_size)
    VALUES(b.id,c.id,c.listing_id,c.endpoint_url,p_success,p_result_code,p_http_status,p_response_size);
  IF p_success THEN
    UPDATE public.api_listings SET verified_at=clock_timestamp() WHERE id=c.listing_id
      AND is_active=false AND source='free-worker' AND lower(seller_wallet)=b.owner_wallet
      AND endpoint_url=c.endpoint_url AND method='GET' AND auth_type='public'
      AND example_request IS NULL AND expected_status_codes IS NULL AND request_schema IS NULL
      AND body_required IS NULL AND dynamic_path_supported=false
      AND path_parameters IS NULL AND query_parameters IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  END IF;
  INSERT INTO public.free_api_events(batch_id,candidate_id,event_code,details)
    VALUES(b.id,c.id,CASE WHEN p_success THEN 'listing_test_passed' ELSE 'listing_test_failed' END,
      jsonb_build_object('code',p_result_code,'http_status',p_http_status));
  RETURN true;
END $$;

CREATE FUNCTION public.free_api_activate(p_candidate_id uuid,p_batch_id uuid) RETURNS boolean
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
  IF EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=c.canonical_endpoint
    AND l.id<>c.listing_id) THEN RAISE EXCEPTION 'free_api_duplicate_listing'; END IF;
  UPDATE public.api_listings SET is_active=true WHERE id=c.listing_id AND is_active=false
    AND lower(seller_wallet)=b.owner_wallet AND source='free-worker' AND endpoint_url=c.endpoint_url
    AND name=c.name AND description=c.description AND price_per_call=c.price_per_call
    AND payment_model='pay-per-call' AND category='Other'
    AND method='GET' AND auth_type='public' AND verified_at IS NOT NULL
    AND example_request IS NULL AND expected_status_codes IS NULL AND request_schema IS NULL
    AND body_required IS NULL AND dynamic_path_supported=false
    AND path_parameters IS NULL AND query_parameters IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  UPDATE public.free_api_candidates SET status='published',updated_at=clock_timestamp() WHERE id=c.id;
  UPDATE public.free_api_batch_items SET status='published',result_code='published',updated_at=clock_timestamp()
    WHERE batch_id=b.id AND candidate_id=c.id;
  INSERT INTO public.free_api_events(batch_id,candidate_id,event_code) VALUES(b.id,c.id,'listing_activated');
  RETURN true;
END $$;

CREATE FUNCTION public.free_api_finish_batch_item(p_batch_id uuid,p_candidate_id uuid,
  p_status text,p_code text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF p_status NOT IN ('retryable','failed') OR p_code !~ '^[a-z0-9_]{1,80}$'
  THEN RAISE EXCEPTION 'free_api_batch_result_invalid'; END IF;
  UPDATE public.free_api_batch_items SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE p_status END,
    result_code=p_code,updated_at=clock_timestamp()
    WHERE batch_id=p_batch_id AND candidate_id=p_candidate_id AND status='processing';
  RETURN FOUND;
END $$;
CREATE FUNCTION public.free_api_retry_batch_item(p_batch_id uuid,p_candidate_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM 1 FROM public.free_api_batches WHERE id=p_batch_id AND execution_deadline>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.free_api_batch_items SET status='pending',updated_at=clock_timestamp()
    WHERE batch_id=p_batch_id AND candidate_id=p_candidate_id AND status='retryable' AND attempts<3;
  IF FOUND THEN UPDATE public.free_api_batches SET status='queued',updated_at=clock_timestamp() WHERE id=p_batch_id; RETURN true; END IF;
  RETURN false;
END $$;
CREATE FUNCTION public.free_api_finish_batch(p_batch_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  UPDATE public.free_api_batch_items SET status='failed',result_code='batch_execution_expired',
    updated_at=clock_timestamp() WHERE batch_id=p_batch_id AND status IN ('pending','processing','retryable')
    AND EXISTS (SELECT 1 FROM public.free_api_batches WHERE id=p_batch_id
      AND execution_deadline<=clock_timestamp());
  UPDATE public.free_api_batches SET status=CASE WHEN EXISTS
    (SELECT 1 FROM public.free_api_batch_items WHERE batch_id=p_batch_id AND status IN ('pending','processing'))
    THEN 'running' ELSE 'completed' END,updated_at=clock_timestamp() WHERE id=p_batch_id;
  RETURN FOUND;
END $$;

-- Admin Test for a disabled listing still uses a server-run safe GET. The
-- database owns its timestamp and requires a successful result before enable.
CREATE FUNCTION public.free_api_mark_verified(p_candidate_id uuid,p_success boolean,
  p_result_code text,p_http_status integer,p_response_size integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c public.free_api_candidates; tested_at timestamptz;
BEGIN
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  IF c.id IS NULL OR c.listing_id IS NULL OR c.status<>'disabled'
    OR c.permission_status<>'ALLOWED' OR c.free_access_status<>'DOCUMENTED_FREE'
    OR p_success IS NOT TRUE OR p_result_code<>'passed' OR p_http_status NOT BETWEEN 200 AND 299
    OR p_response_size NOT BETWEEN 1 AND 65536 THEN RAISE EXCEPTION 'free_api_verification_gate'; END IF;
  tested_at:=clock_timestamp();
  INSERT INTO public.free_api_admin_verification_tests(candidate_id,listing_id,endpoint_url,
    result_code,http_status,response_size,tested_at)
    VALUES(c.id,c.listing_id,c.endpoint_url,p_result_code,p_http_status,p_response_size,tested_at);
  UPDATE public.api_listings SET verified_at=tested_at WHERE id=c.listing_id
    AND is_active=false AND source='free-worker' AND endpoint_url=c.endpoint_url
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
    AND source='free-worker' AND endpoint_url=c.endpoint_url
    AND (p_action<>'enable' OR (verified_at>=c.last_test_at AND method='GET'
      AND name=c.name AND description=c.description AND price_per_call=c.price_per_call
      AND payment_model='pay-per-call' AND category='Other'
      AND auth_type='public' AND example_request IS NULL AND expected_status_codes IS NULL
      AND request_schema IS NULL AND body_required IS NULL AND dynamic_path_supported=false
      AND path_parameters IS NULL AND query_parameters IS NULL));
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  UPDATE public.free_api_candidates SET status=CASE p_action WHEN 'enable' THEN 'published'
    WHEN 'disable' THEN 'disabled' ELSE 'removed' END,updated_at=clock_timestamp() WHERE id=c.id;
  INSERT INTO public.free_api_events(candidate_id,event_code) VALUES(c.id,'listing_'||p_action||'d');
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.free_api_listing_collision_guard(),
  public.free_api_existing_endpoints(text[]),
  public.free_api_create_batch(text,text,text,timestamptz,jsonb),
  public.free_api_claim_batch_item(uuid),public.free_api_publish(uuid,uuid),
  public.free_api_record_verification(uuid,uuid,boolean,text,integer,integer),
  public.free_api_activate(uuid,uuid),public.free_api_finish_batch_item(uuid,uuid,text,text),
  public.free_api_retry_batch_item(uuid,uuid),public.free_api_finish_batch(uuid),
  public.free_api_mark_verified(uuid,boolean,text,integer,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_api_create_batch(text,text,text,timestamptz,jsonb),
  public.free_api_existing_endpoints(text[]),
  public.free_api_claim_batch_item(uuid),public.free_api_publish(uuid,uuid),
  public.free_api_record_verification(uuid,uuid,boolean,text,integer,integer),
  public.free_api_activate(uuid,uuid),public.free_api_finish_batch_item(uuid,uuid,text,text),
  public.free_api_retry_batch_item(uuid,uuid),public.free_api_finish_batch(uuid),
  public.free_api_mark_verified(uuid,boolean,text,integer,integer) TO service_role;

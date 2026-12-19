-- Independent Free API inventory and control plane. No browser role has access.
CREATE TABLE public.free_api_control (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  desired_state text NOT NULL DEFAULT 'stopped' CHECK (desired_state IN ('running','stopped')),
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  source_cursor jsonb NOT NULL DEFAULT '{"source":0,"guru":0,"historical":0}'::jsonb,
  current_run_id uuid,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO public.free_api_control(id) VALUES (1);

CREATE TABLE public.free_api_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  generation uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','running','stopped','completed','failed')),
  workflow_run_id text UNIQUE,
  processed_count integer NOT NULL DEFAULT 0,
  discovered_count integer NOT NULL DEFAULT 0,
  rejected_count integer NOT NULL DEFAULT 0,
  qualified_count integer NOT NULL DEFAULT 0,
  published_count integer NOT NULL DEFAULT 0,
  activity text,
  error_code text,
  heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz
);
CREATE UNIQUE INDEX free_api_one_active_run ON public.free_api_runs ((true)) WHERE status IN ('queued','running');
ALTER TABLE public.free_api_control ADD CONSTRAINT free_api_control_run_fk
  FOREIGN KEY (current_run_id) REFERENCES public.free_api_runs(id);

CREATE TABLE public.free_api_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_endpoint text NOT NULL UNIQUE,
  name text NOT NULL,
  provider text NOT NULL,
  endpoint_url text NOT NULL,
  documentation_url text,
  source_type text NOT NULL CHECK (source_type IN ('apis_guru','historical','historical_listing')),
  source_url text NOT NULL,
  description text NOT NULL DEFAULT '',
  auth_type text NOT NULL DEFAULT 'public' CHECK (auth_type IN ('public','required','unknown')),
  free_access_status text NOT NULL DEFAULT 'UNKNOWN'
    CHECK (free_access_status IN ('UNKNOWN','DOCUMENTED_FREE','PAID_ONLY')),
  free_tier text,
  rate_limit text,
  permission_status text NOT NULL DEFAULT 'UNKNOWN'
    CHECK (permission_status IN ('ALLOWED','PROHIBITED','UNKNOWN','REVIEW_REQUIRED')),
  permission_evidence_url text,
  permission_evidence text,
  permission_reviewed_by text,
  permission_reviewed_at timestamptz,
  technical_status text NOT NULL DEFAULT 'UNTESTED'
    CHECK (technical_status IN ('UNTESTED','PASSED','FAILED','BLOCKED')),
  last_test_at timestamptz,
  last_test_code text,
  last_http_status integer,
  last_latency_ms integer,
  status text NOT NULL DEFAULT 'discovered'
    CHECK (status IN ('discovered','qualified','rejected','published','disabled','removed')),
  reject_code text,
  listing_id uuid UNIQUE REFERENCES public.api_listings(id),
  publication_attempts integer NOT NULL DEFAULT 0 CHECK (publication_attempts BETWEEN 0 AND 3),
  price_per_call numeric(10,6) NOT NULL DEFAULT 0.001 CHECK (price_per_call > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (permission_status <> 'ALLOWED' OR
    (permission_evidence_url IS NOT NULL AND permission_evidence IS NOT NULL
      AND permission_reviewed_by='0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
      AND permission_reviewed_at IS NOT NULL))
);
CREATE INDEX free_api_candidates_status ON public.free_api_candidates(status,updated_at DESC);
CREATE INDEX free_api_candidates_permission ON public.free_api_candidates(permission_status,technical_status);

CREATE TABLE public.free_api_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  candidate_id uuid REFERENCES public.free_api_candidates(id),
  run_id uuid REFERENCES public.free_api_runs(id),
  event_code text NOT NULL CHECK (event_code ~ '^[a-z0-9_]{1,80}$'),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX free_api_events_recent ON public.free_api_events(created_at DESC);
CREATE INDEX free_api_events_candidate ON public.free_api_events(candidate_id,id DESC);

CREATE TABLE public.free_api_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_wallet text NOT NULL CHECK (owner_wallet ~ '^0x[0-9a-f]{40}$'),
  nonce text NOT NULL UNIQUE CHECK (nonce ~ '^0x[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  max_listings integer NOT NULL CHECK (max_listings BETWEEN 1 AND 25),
  signature text NOT NULL CHECK (length(signature) BETWEEN 130 AND 16386 AND signature ~ '^0x[0-9a-f]+$'),
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_listings),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '7 days')
);
CREATE INDEX free_api_grants_active ON public.free_api_grants(created_at DESC) WHERE revoked_at IS NULL;

CREATE TABLE public.free_api_budget (
  budget_day date NOT NULL,
  scope text NOT NULL,
  used integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  PRIMARY KEY (budget_day,scope)
);

ALTER TABLE public.free_api_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.free_api_control,public.free_api_runs,public.free_api_candidates,
  public.free_api_events,public.free_api_grants,public.free_api_budget FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.free_api_control,public.free_api_runs,
  public.free_api_candidates,public.free_api_events,public.free_api_grants,public.free_api_budget TO service_role;
REVOKE ALL ON SEQUENCE public.free_api_events_id_seq FROM PUBLIC,anon,authenticated;
GRANT USAGE,SELECT ON SEQUENCE public.free_api_events_id_seq TO service_role;

CREATE FUNCTION public.free_api_charge_budget(p_scope text,p_limit integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n integer;
BEGIN
  IF p_scope !~ '^[a-z0-9_.:-]{1,120}$' OR p_limit NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'free_api_budget_invalid'; END IF;
  INSERT INTO public.free_api_budget(budget_day,scope,used) VALUES(current_date,p_scope,1)
    ON CONFLICT(budget_day,scope) DO UPDATE SET used=public.free_api_budget.used+1
      WHERE public.free_api_budget.used<p_limit RETURNING used INTO n;
  RETURN n IS NOT NULL;
END $$;

CREATE FUNCTION public.free_api_existing_endpoint(p_endpoint text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS(SELECT 1 FROM public.api_listings WHERE lower(endpoint_url)=p_endpoint)
$$;

CREATE FUNCTION public.free_api_register_grant(p_wallet text,p_nonce text,p_issued_at timestamptz,
  p_expires_at timestamptz,p_max_listings integer,p_signature text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE new_id uuid;
BEGIN
  IF p_wallet<>'0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    THEN RAISE EXCEPTION 'free_api_owner_invalid'; END IF;
  PERFORM 1 FROM public.free_api_control WHERE id=1 FOR UPDATE;
  UPDATE public.free_api_grants SET revoked_at=clock_timestamp()
    WHERE owner_wallet=p_wallet AND revoked_at IS NULL;
  INSERT INTO public.free_api_grants(owner_wallet,nonce,issued_at,expires_at,max_listings,signature)
    VALUES(p_wallet,p_nonce,p_issued_at,p_expires_at,p_max_listings,p_signature) RETURNING id INTO new_id;
  INSERT INTO public.free_api_events(event_code,details) VALUES('grant_issued',jsonb_build_object('grant_id',new_id));
  RETURN new_id;
END $$;

CREATE FUNCTION public.free_api_revoke_grant(p_wallet text,p_grant_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE changed boolean;
BEGIN
  IF p_wallet<>'0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    THEN RAISE EXCEPTION 'free_api_owner_invalid'; END IF;
  PERFORM 1 FROM public.free_api_control WHERE id=1 FOR UPDATE;
  UPDATE public.free_api_grants SET revoked_at=clock_timestamp()
    WHERE id=p_grant_id AND owner_wallet=p_wallet AND revoked_at IS NULL;
  changed:=FOUND;
  IF changed THEN INSERT INTO public.free_api_events(event_code,details)
    VALUES('grant_revoked',jsonb_build_object('grant_id',p_grant_id)); END IF;
  RETURN changed;
END $$;

-- Every RPC is service-role only. The signed grant is verified in the Admin
-- route; database transactions enforce limits, ownership and state races.
CREATE FUNCTION public.free_api_start(p_mode text) RETURNS public.free_api_runs
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.free_api_control; r public.free_api_runs;
BEGIN
  SELECT * INTO c FROM public.free_api_control WHERE id=1 FOR UPDATE;
  IF c.desired_state='running' THEN
    IF EXISTS (SELECT 1 FROM public.free_api_runs WHERE id=c.current_run_id
      AND status IN ('queued','running') AND heartbeat_at<clock_timestamp()-interval '2 hours') THEN
      UPDATE public.free_api_runs SET status='failed',error_code='stale_heartbeat',
        activity='Stale run reconciled',finished_at=clock_timestamp() WHERE id=c.current_run_id;
    ELSE RAISE EXCEPTION 'free_api_already_running'; END IF;
  END IF;
  IF p_mode NOT IN ('start','resume') THEN RAISE EXCEPTION 'free_api_invalid_mode'; END IF;
  IF p_mode='start' THEN
    UPDATE public.free_api_control SET source_cursor='{"source":0,"guru":0,"historical":0}'::jsonb WHERE id=1;
  END IF;
  INSERT INTO public.free_api_runs(generation,status,activity)
    VALUES(gen_random_uuid(),'queued','Starting') RETURNING * INTO r;
  UPDATE public.free_api_control SET desired_state='running',generation=r.generation,
    current_run_id=r.id,updated_at=clock_timestamp() WHERE id=1;
  INSERT INTO public.free_api_events(run_id,event_code) VALUES(r.id,'run_started');
  RETURN r;
END $$;

CREATE FUNCTION public.free_api_stop() RETURNS public.free_api_runs
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r public.free_api_runs;
BEGIN
  UPDATE public.free_api_control SET desired_state='stopped',updated_at=clock_timestamp()
    WHERE id=1 RETURNING current_run_id INTO r.id;
  UPDATE public.free_api_runs SET status='stopped',activity='Stopped',finished_at=clock_timestamp()
    WHERE id=r.id AND status IN ('queued','running') RETURNING * INTO r;
  IF r.id IS NOT NULL THEN INSERT INTO public.free_api_events(run_id,event_code) VALUES(r.id,'run_stopped'); END IF;
  RETURN r;
END $$;

CREATE FUNCTION public.free_api_advance(p_run_id uuid,p_expected_cursor jsonb,p_cursor jsonb,p_activity text,
  p_processed integer,p_discovered integer,p_rejected integer,p_qualified integer,p_published integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.free_api_control;
BEGIN
  SELECT * INTO c FROM public.free_api_control WHERE id=1 FOR UPDATE;
  IF c.desired_state<>'running' OR c.current_run_id IS DISTINCT FROM p_run_id THEN RETURN false; END IF;
  IF c.source_cursor IS DISTINCT FROM p_expected_cursor THEN RETURN false; END IF;
  IF p_cursor IS NULL OR octet_length(p_cursor::text)>256 OR
    p_processed NOT BETWEEN 0 AND 10 OR p_discovered NOT BETWEEN 0 AND 10 OR
    p_rejected NOT BETWEEN 0 AND 10 OR p_qualified NOT BETWEEN 0 AND 10 OR
    p_published NOT BETWEEN 0 AND 10 THEN RAISE EXCEPTION 'free_api_invalid_checkpoint'; END IF;
  UPDATE public.free_api_control SET source_cursor=p_cursor,updated_at=clock_timestamp() WHERE id=1;
  UPDATE public.free_api_runs SET status='running',heartbeat_at=clock_timestamp(),activity=left(p_activity,200),
    processed_count=processed_count+p_processed,discovered_count=discovered_count+p_discovered,
    rejected_count=rejected_count+p_rejected,qualified_count=qualified_count+p_qualified,
    published_count=published_count+p_published WHERE id=p_run_id AND status IN ('queued','running');
  RETURN FOUND;
END $$;

CREATE FUNCTION public.free_api_publish(p_candidate_id uuid,p_grant_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.free_api_candidates; g public.free_api_grants; new_id uuid;
BEGIN
  PERFORM 1 FROM public.free_api_control WHERE id=1 AND desired_state='running' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_stopped'; END IF;
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  SELECT * INTO g FROM public.free_api_grants WHERE id=p_grant_id FOR UPDATE;
  IF c.id IS NULL OR g.id IS NULL OR c.status NOT IN ('discovered','qualified') OR c.listing_id IS NOT NULL
    OR c.permission_status<>'ALLOWED' OR c.permission_reviewed_at IS NULL
    OR c.technical_status<>'PASSED' OR c.last_test_at IS NULL OR c.last_test_at<clock_timestamp()-interval '1 hour'
    OR c.auth_type<>'public' OR c.free_access_status<>'DOCUMENTED_FREE'
    OR c.permission_evidence_url IS NULL OR c.permission_evidence IS NULL
    OR g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp() OR g.used_count>=g.max_listings
    OR g.owner_wallet<>'0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
  THEN RAISE EXCEPTION 'free_api_publication_gate'; END IF;
  IF EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=c.canonical_endpoint) THEN
    RAISE EXCEPTION 'free_api_duplicate_listing';
  END IF;
  -- A global advisory lock protects the endpoint check against other Free
  -- publishers. Manual seller creation remains independent and must be
  -- rechecked immediately before activation.
  PERFORM pg_advisory_xact_lock(hashtextextended(c.canonical_endpoint,42));
  IF EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=c.canonical_endpoint) THEN
    RAISE EXCEPTION 'free_api_duplicate_listing'; END IF;
  INSERT INTO public.api_listings(name,description,category,price_per_call,payment_model,
    seller_wallet,auth_type,endpoint_url,method,is_active,source)
  VALUES(c.name,c.description,'Other',c.price_per_call,'pay-per-call',
    g.owner_wallet,'public',c.endpoint_url,'GET',false,'free-worker') RETURNING id INTO new_id;
  UPDATE public.free_api_grants SET used_count=used_count+1 WHERE id=g.id;
  UPDATE public.free_api_candidates SET listing_id=new_id,updated_at=clock_timestamp() WHERE id=c.id;
  INSERT INTO public.free_api_events(candidate_id,event_code,details)
    VALUES(c.id,'listing_created',jsonb_build_object('listing_id',new_id,'grant_id',g.id));
  RETURN new_id;
END $$;

CREATE FUNCTION public.free_api_activate(p_candidate_id uuid,p_grant_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.free_api_candidates; g public.free_api_grants;
BEGIN
  PERFORM 1 FROM public.free_api_control WHERE id=1 AND desired_state='running' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_stopped'; END IF;
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  SELECT * INTO g FROM public.free_api_grants WHERE id=p_grant_id FOR UPDATE;
  IF c.id IS NULL OR g.id IS NULL OR c.listing_id IS NULL OR c.status IN ('disabled','removed','rejected')
    OR c.permission_status<>'ALLOWED' OR c.free_access_status<>'DOCUMENTED_FREE' OR c.technical_status<>'PASSED'
    OR c.last_test_at IS NULL OR c.last_test_at<clock_timestamp()-interval '1 hour' OR g.revoked_at IS NOT NULL
    OR g.expires_at<=clock_timestamp() OR g.owner_wallet<>'0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    OR NOT EXISTS (SELECT 1 FROM public.free_api_events e WHERE e.candidate_id=c.id
      AND e.event_code='listing_created' AND e.details->>'grant_id'=g.id::text)
  THEN RAISE EXCEPTION 'free_api_activation_gate'; END IF;
  IF EXISTS (SELECT 1 FROM public.api_listings l WHERE lower(l.endpoint_url)=c.canonical_endpoint
      AND l.id<>c.listing_id) THEN RAISE EXCEPTION 'free_api_duplicate_listing'; END IF;
  UPDATE public.api_listings SET is_active=true WHERE id=c.listing_id AND lower(seller_wallet)=g.owner_wallet
    AND verified_at IS NOT NULL AND verified_at>=c.last_test_at
    AND method='GET' AND auth_type='public' AND source='free-worker'
    AND endpoint_url=c.endpoint_url AND example_request IS NULL AND expected_status_codes IS NULL
    AND request_schema IS NULL AND body_required IS NULL AND dynamic_path_supported=false
    AND path_parameters IS NULL AND query_parameters IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  UPDATE public.free_api_candidates SET status='published',updated_at=clock_timestamp() WHERE id=c.id;
  INSERT INTO public.free_api_events(candidate_id,event_code) VALUES(c.id,'listing_activated');
  RETURN true;
END $$;

CREATE FUNCTION public.free_api_mark_verified(p_candidate_id uuid,p_test_at timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.free_api_candidates;
BEGIN
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  IF c.id IS NULL OR c.listing_id IS NULL OR c.status IN ('rejected','removed')
    OR c.permission_status<>'ALLOWED' OR c.free_access_status<>'DOCUMENTED_FREE' OR c.auth_type<>'public'
    OR (c.status='qualified' AND c.publication_attempts=0)
    OR p_test_at < clock_timestamp()-interval '5 minutes' OR p_test_at>clock_timestamp()+interval '5 seconds'
  THEN RAISE EXCEPTION 'free_api_verification_gate'; END IF;
  UPDATE public.api_listings SET verified_at=clock_timestamp() WHERE id=c.listing_id
    AND seller_wallet='0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    AND source='free-worker' AND is_active=false AND method='GET' AND auth_type='public'
    AND endpoint_url=c.endpoint_url AND example_request IS NULL AND expected_status_codes IS NULL
    AND request_schema IS NULL AND body_required IS NULL AND dynamic_path_supported=false
    AND path_parameters IS NULL AND query_parameters IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  UPDATE public.free_api_candidates SET technical_status='PASSED',last_test_at=p_test_at,
    last_test_code='passed',updated_at=clock_timestamp() WHERE id=c.id;
  INSERT INTO public.free_api_events(candidate_id,event_code) VALUES(c.id,'listing_verified');
  RETURN true;
END $$;

CREATE FUNCTION public.free_api_claim_verification(p_candidate_id uuid,p_grant_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.free_api_candidates; g public.free_api_grants;
BEGIN
  PERFORM 1 FROM public.free_api_control WHERE id=1 AND desired_state='running' FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  SELECT * INTO g FROM public.free_api_grants WHERE id=p_grant_id FOR UPDATE;
  IF c.id IS NULL OR g.id IS NULL OR c.listing_id IS NULL OR c.status<>'qualified'
    OR c.publication_attempts>=3 OR c.permission_status<>'ALLOWED'
    OR c.free_access_status<>'DOCUMENTED_FREE' OR g.revoked_at IS NOT NULL
    OR g.expires_at<=clock_timestamp() OR g.owner_wallet<>'0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    OR NOT EXISTS (SELECT 1 FROM public.free_api_events e WHERE e.candidate_id=c.id
      AND e.event_code='listing_created' AND e.details->>'grant_id'=g.id::text)
    OR NOT EXISTS (SELECT 1 FROM public.api_listings l WHERE l.id=c.listing_id
      AND l.seller_wallet=g.owner_wallet AND l.source='free-worker' AND l.is_active=false
      AND l.endpoint_url=c.endpoint_url AND l.method='GET' AND l.auth_type='public')
  THEN RETURN false; END IF;
  UPDATE public.free_api_candidates SET publication_attempts=publication_attempts+1,
    updated_at=clock_timestamp() WHERE id=c.id;
  INSERT INTO public.free_api_events(candidate_id,event_code,details)
    VALUES(c.id,'verification_attempt',jsonb_build_object('attempt',c.publication_attempts+1));
  RETURN true;
END $$;

CREATE FUNCTION public.free_api_manage(p_candidate_id uuid,p_action text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.free_api_candidates;
BEGIN
  SELECT * INTO c FROM public.free_api_candidates WHERE id=p_candidate_id FOR UPDATE;
  IF c.id IS NULL OR c.listing_id IS NULL OR p_action NOT IN ('disable','enable','remove')
    OR c.status='removed' OR (p_action='enable' AND c.status<>'disabled')
    OR (p_action='disable' AND c.status<>'published')
    OR (p_action='remove' AND c.status NOT IN ('published','disabled'))
  THEN RAISE EXCEPTION 'free_api_management_gate'; END IF;
  IF p_action='enable' AND (c.permission_status<>'ALLOWED' OR c.free_access_status<>'DOCUMENTED_FREE'
    OR c.technical_status<>'PASSED'
    OR c.last_test_at IS NULL OR c.last_test_at<clock_timestamp()-interval '1 hour') THEN
    RAISE EXCEPTION 'free_api_enable_requires_test'; END IF;
  UPDATE public.api_listings SET is_active=(p_action='enable') WHERE id=c.listing_id
    AND seller_wallet='0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    AND source='free-worker' AND (p_action<>'enable' OR verified_at>=c.last_test_at);
  IF NOT FOUND THEN RAISE EXCEPTION 'free_api_listing_changed'; END IF;
  UPDATE public.free_api_candidates SET status=CASE p_action WHEN 'enable' THEN 'published'
    WHEN 'disable' THEN 'disabled' ELSE 'removed' END,updated_at=clock_timestamp() WHERE id=c.id;
  INSERT INTO public.free_api_events(candidate_id,event_code) VALUES(c.id,'listing_'||p_action||'d');
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.free_api_start(text),public.free_api_stop(),
  public.free_api_charge_budget(text,integer),public.free_api_existing_endpoint(text),
  public.free_api_register_grant(text,text,timestamptz,timestamptz,integer,text),
  public.free_api_revoke_grant(text,uuid),
  public.free_api_advance(uuid,jsonb,jsonb,text,integer,integer,integer,integer,integer),
  public.free_api_publish(uuid,uuid),public.free_api_activate(uuid,uuid),
  public.free_api_mark_verified(uuid,timestamptz),public.free_api_claim_verification(uuid,uuid),
  public.free_api_manage(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_api_start(text),public.free_api_stop(),
  public.free_api_charge_budget(text,integer),public.free_api_existing_endpoint(text),
  public.free_api_register_grant(text,text,timestamptz,timestamptz,integer,text),
  public.free_api_revoke_grant(text,uuid),
  public.free_api_advance(uuid,jsonb,jsonb,text,integer,integer,integer,integer,integer),
  public.free_api_publish(uuid,uuid),public.free_api_activate(uuid,uuid),
  public.free_api_mark_verified(uuid,timestamptz),public.free_api_claim_verification(uuid,uuid),
  public.free_api_manage(uuid,text) TO service_role;

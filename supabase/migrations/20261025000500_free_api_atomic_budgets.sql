-- Free Worker requests reserve every applicable scope in one transaction.
-- The existing numerical limits remain in application code; denied reservations
-- cannot leave partial counter increments behind.
CREATE TABLE public.free_api_budget_reservations (
  request_id uuid PRIMARY KEY,
  budget_day date NOT NULL,
  scope_limits jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (jsonb_typeof(scope_limits) = 'array')
);

CREATE TABLE public.free_api_budget_pauses (
  pause_key text NOT NULL,
  scope text NOT NULL,
  resume_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (pause_key, scope),
  CHECK (pause_key ~ '^[a-z_]{1,40}$'),
  CHECK (scope ~ '^[a-z0-9_.:-]{1,120}$')
);
CREATE INDEX free_api_budget_pauses_resume ON public.free_api_budget_pauses(resume_at);

ALTER TABLE public.free_api_budget_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_api_budget_pauses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.free_api_budget_reservations,public.free_api_budget_pauses FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON public.free_api_budget_reservations TO service_role;
GRANT SELECT,INSERT,UPDATE ON public.free_api_budget_pauses TO service_role;

CREATE FUNCTION public.free_api_reserve_budget(p_request_id uuid,p_scopes jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE entry jsonb; item record; old_scopes jsonb; current_used integer; exhausted_at timestamptz;
BEGIN
  IF p_request_id IS NULL OR jsonb_typeof(p_scopes) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_scopes) NOT BETWEEN 1 AND 8 THEN
    RAISE EXCEPTION 'free_api_budget_invalid';
  END IF;
  FOR entry IN SELECT value FROM jsonb_array_elements(p_scopes) LOOP
    IF jsonb_typeof(entry) IS DISTINCT FROM 'object'
      OR entry->>'scope' !~ '^[a-z0-9_.:-]{1,120}$'
      OR jsonb_typeof(entry->'limit') IS DISTINCT FROM 'number'
      OR entry->>'limit' !~ '^[0-9]{1,3}$'
      OR (entry->>'limit')::integer NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'free_api_budget_invalid';
    END IF;
  END LOOP;
  IF (SELECT count(DISTINCT value->>'scope') FROM jsonb_array_elements(p_scopes))
    <> jsonb_array_length(p_scopes) THEN RAISE EXCEPTION 'free_api_budget_duplicate_scope'; END IF;

  -- All Free Worker reservations serialize, including claims for previously absent rows.
  PERFORM pg_advisory_xact_lock(5042, 250005);
  SELECT scope_limits INTO old_scopes FROM public.free_api_budget_reservations
    WHERE request_id=p_request_id;
  IF FOUND THEN
    IF old_scopes IS DISTINCT FROM p_scopes THEN RAISE EXCEPTION 'free_api_budget_replay_mismatch'; END IF;
    RETURN jsonb_build_object('status','replayed');
  END IF;

  FOR item IN
    SELECT value->>'scope' AS scope,(value->>'limit')::integer AS cap
    FROM jsonb_array_elements(p_scopes)
    ORDER BY CASE WHEN value->>'scope'='total' THEN 0
      WHEN value->>'scope' LIKE 'hour:%' THEN 2
      WHEN value->>'scope' LIKE 'minute:%' THEN 3 ELSE 1 END,value->>'scope'
  LOOP
    SELECT used INTO current_used FROM public.free_api_budget
      WHERE budget_day=current_date AND scope=item.scope;
    IF coalesce(current_used,0)>=item.cap THEN
      exhausted_at:=CASE WHEN item.scope LIKE 'minute:%'
        THEN date_trunc('minute',clock_timestamp())+interval '1 minute'
        WHEN item.scope LIKE 'hour:%'
        THEN date_trunc('hour',clock_timestamp())+interval '1 hour'
        ELSE (current_date+1)::timestamp AT TIME ZONE current_setting('TimeZone') END;
      RETURN jsonb_build_object('status','exhausted','scope',item.scope,
        'reset_at',exhausted_at);
    END IF;
  END LOOP;

  INSERT INTO public.free_api_budget_reservations(request_id,budget_day,scope_limits)
    VALUES(p_request_id,current_date,p_scopes);
  FOR item IN SELECT value->>'scope' AS scope FROM jsonb_array_elements(p_scopes) LOOP
    INSERT INTO public.free_api_budget(budget_day,scope,used) VALUES(current_date,item.scope,1)
      ON CONFLICT(budget_day,scope) DO UPDATE SET used=public.free_api_budget.used+1;
  END LOOP;
  RETURN jsonb_build_object('status','claimed');
END $$;

REVOKE ALL ON FUNCTION public.free_api_reserve_budget(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.free_api_reserve_budget(uuid,jsonb) TO service_role;

-- During a rolling application release, older Free Worker instances may still
-- call the legacy single-scope RPC. Serialize those calls with reservations so
-- the old path cannot race a new multi-scope check past an existing cap.
CREATE OR REPLACE FUNCTION public.free_api_charge_budget(p_scope text,p_limit integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n integer;
BEGIN
  IF p_scope !~ '^[a-z0-9_.:-]{1,120}$' OR p_limit NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'free_api_budget_invalid'; END IF;
  PERFORM pg_advisory_xact_lock(5042,250005);
  INSERT INTO public.free_api_budget(budget_day,scope,used) VALUES(current_date,p_scope,1)
    ON CONFLICT(budget_day,scope) DO UPDATE SET used=public.free_api_budget.used+1
      WHERE public.free_api_budget.used<p_limit RETURNING used INTO n;
  RETURN n IS NOT NULL;
END $$;

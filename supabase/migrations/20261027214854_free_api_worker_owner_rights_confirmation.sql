-- Local additive adjustment. No backfill, provider permission edits, or automatic publication.
ALTER TABLE public.api_listings ADD COLUMN owner_rights_confirmation jsonb;
COMMENT ON COLUMN public.api_listings.owner_rights_confirmation IS
  'Authenticated owner declaration for paid API access; not provider permission or independent verification. Candidate evidence remains unchanged.';

CREATE OR REPLACE FUNCTION public.free_worker_listing_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE candidate public.free_worker_apis;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.free_worker_candidate_id IS DISTINCT FROM NEW.free_worker_candidate_id THEN
    RAISE EXCEPTION 'Worker listing association is immutable';
  END IF;
  IF NEW.free_worker_candidate_id IS NULL THEN RETURN NEW; END IF;
  -- Disabling a product must remain possible even if saved rights later change.
  IF TG_OP = 'UPDATE' AND NOT NEW.is_active
    AND (to_jsonb(NEW) - 'is_active') = (to_jsonb(OLD) - 'is_active') THEN RETURN NEW; END IF;
  SELECT * INTO candidate FROM public.free_worker_apis WHERE id = NEW.free_worker_candidate_id FOR UPDATE;
  IF candidate.id IS NULL OR candidate.removed_at IS NOT NULL
    OR candidate.lead->>'duplicateOf' IS NOT NULL
    OR candidate.result->>'technical' IS DISTINCT FROM 'PASSED'
    OR candidate.result->>'freeAccess' IS DISTINCT FROM 'VERIFIED'
    OR candidate.result->>'termsChecked' IS DISTINCT FROM 'true'
    OR coalesce(candidate.result->>'permission','') NOT IN ('ALLOWED','UNKNOWN','REVIEW_REQUIRED')
    OR NEW.seller_wallet IS DISTINCT FROM '0x540a0027509b1c9aa0a2c5c65491cc97083e16de'
    OR NEW.endpoint_url IS DISTINCT FROM candidate.result->>'endpoint'
    OR NEW.method IS DISTINCT FROM 'GET' OR NEW.auth_type IS DISTINCT FROM 'public'
    OR NEW.encrypted_key IS NOT NULL OR NEW.body_required IS TRUE OR NEW.dynamic_path_supported IS TRUE
    OR coalesce(NEW.path_parameters,'[]'::jsonb) <> '[]'::jsonb
    OR coalesce(NEW.query_parameters,'[]'::jsonb) <> '[]'::jsonb
    OR NEW.request_schema IS NOT NULL
    OR NEW.payment_model IS DISTINCT FROM 'pay-per-call' OR NEW.price_per_call < 0 THEN
    RAISE EXCEPTION 'Worker listing contract does not match saved candidate';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.seller_wallet || ':' || NEW.endpoint_url, 0));
  IF EXISTS (SELECT 1 FROM public.api_listings WHERE seller_wallet = NEW.seller_wallet AND endpoint_url = NEW.endpoint_url AND id <> NEW.id) THEN
    RAISE EXCEPTION 'Endpoint already has a Seller listing';
  END IF;
  IF candidate.listing_id IS NOT NULL AND candidate.listing_id <> NEW.id THEN
    RAISE EXCEPTION 'Candidate already has a listing reference';
  END IF;
  -- Owner declaration is separate from the unchanged provider permission findings.
  IF NEW.price_per_call > 0 AND (
    NEW.owner_rights_confirmation IS NULL
    OR jsonb_typeof(NEW.owner_rights_confirmation) IS DISTINCT FROM 'object'
    OR NEW.owner_rights_confirmation->'confirmed' IS DISTINCT FROM 'true'::jsonb
    OR NEW.owner_rights_confirmation->>'version' IS DISTINCT FROM 'paid-api-access-v1'
    OR NEW.owner_rights_confirmation->>'owner' IS DISTINCT FROM NEW.seller_wallet
    OR NEW.owner_rights_confirmation->>'candidateId' IS DISTINCT FROM NEW.free_worker_candidate_id
    OR NEW.owner_rights_confirmation->>'endpoint' IS DISTINCT FROM NEW.endpoint_url
    OR nullif(NEW.owner_rights_confirmation->>'confirmedAt','') IS NULL) THEN
    RAISE EXCEPTION 'Explicit owner confirmation of established paid proxy/resale rights is required';
  END IF;
  IF NEW.is_active AND NEW.verified_at IS NULL THEN RAISE EXCEPTION 'Verify the endpoint before activation'; END IF;
  UPDATE public.free_worker_apis SET listing_id = NEW.id,
    published_at = CASE WHEN NEW.is_active THEN coalesce(published_at, now()) ELSE published_at END
    WHERE id = candidate.id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.free_worker_listing_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.free_worker_listing_guard() TO service_role;

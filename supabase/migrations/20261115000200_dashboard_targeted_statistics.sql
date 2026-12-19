-- Targeted Dashboard statistics. The seller summary keeps exact financial
-- totals in Postgres while the per-API arrays are limited to the API IDs the
-- caller is currently rendering or explicitly requested.

CREATE OR REPLACE FUNCTION public.dashboard_seller_statistics_for_apis(
  p_seller_wallet text,
  p_api_ids uuid[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  WITH seller_apis AS MATERIALIZED (
    SELECT id, name, is_active
    FROM public.api_listings
    WHERE lower(seller_wallet) = lower(p_seller_wallet)
  ),
  requested_apis AS MATERIALIZED (
    SELECT a.id, a.name
    FROM seller_apis a
    WHERE a.id = ANY(coalesce(p_api_ids, ARRAY[]::uuid[]))
  ),
  purchase_totals AS MATERIALIZED (
    SELECT p.api_id,
           count(*)::integer AS calls,
           coalesce(sum(p.amount_usdc), 0)::numeric AS gross,
           coalesce(sum(p.seller_share_usdc), 0)::numeric AS seller_share
    FROM public.purchases p
    JOIN seller_apis a ON a.id = p.api_id
    GROUP BY p.api_id
  ),
  reserved AS (
    SELECT coalesce(sum(amount_usdc), 0)::numeric AS amount
    FROM public.seller_withdrawals
    WHERE lower(seller_wallet) = lower(p_seller_wallet)
      AND status IN ('pending_mint', 'submission_unknown', 'mint_unknown', 'minted', 'failed')
  )
  SELECT jsonb_build_object(
    'total_earnings', coalesce((SELECT sum(gross) FROM purchase_totals), 0)::numeric,
    'accumulated_share', coalesce((SELECT sum(seller_share) FROM purchase_totals), 0)::numeric,
    'in_flight_withdrawals', (SELECT amount FROM reserved),
    'withdrawable_balance', coalesce((SELECT sum(seller_share) FROM purchase_totals), 0)::numeric - (SELECT amount FROM reserved),
    'total_calls', coalesce((SELECT sum(calls)::integer FROM purchase_totals), 0),
    'listing_count', (SELECT count(*)::integer FROM seller_apis),
    'active_listing_count', (SELECT count(*)::integer FROM seller_apis WHERE is_active),
    'earnings_by_api', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'api_id', a.id,
        'api_name', a.name,
        'total', p.gross,
        'calls', p.calls
      ) ORDER BY a.name, a.id)
      FROM purchase_totals p
      JOIN requested_apis a ON a.id = p.api_id
    ), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.dashboard_seller_earnings_for_apis(
  p_seller_wallet text,
  p_api_ids uuid[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  WITH requested_apis AS MATERIALIZED (
    SELECT id, name
    FROM public.api_listings
    WHERE lower(seller_wallet) = lower(p_seller_wallet)
      AND id = ANY(coalesce(p_api_ids, ARRAY[]::uuid[]))
  ),
  purchase_totals AS (
    SELECT p.api_id,
           count(*)::integer AS calls,
           coalesce(sum(p.amount_usdc), 0)::numeric AS gross
    FROM public.purchases p
    JOIN requested_apis a ON a.id = p.api_id
    GROUP BY p.api_id
  )
  SELECT jsonb_build_object(
    'earnings_by_api', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'api_id', a.id,
        'api_name', a.name,
        'total', p.gross,
        'calls', p.calls
      ) ORDER BY a.name, a.id)
      FROM purchase_totals p
      JOIN requested_apis a ON a.id = p.api_id
    ), '[]'::jsonb),
    'earnings_by_api_page', jsonb_build_object(
      'page', 1,
      'limit', 100,
      'has_more', false,
      'next_page', NULL
    ),
    'earnings_by_api_total_count', (SELECT count(*)::integer FROM purchase_totals)
  );
$$;

CREATE OR REPLACE FUNCTION public.dashboard_seller_call_groups_for_apis(
  p_seller_wallet text,
  p_api_ids uuid[],
  p_recent_per_api integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  WITH requested_apis AS MATERIALIZED (
    SELECT id, name
    FROM public.api_listings
    WHERE lower(seller_wallet) = lower(p_seller_wallet)
      AND id = ANY(coalesce(p_api_ids, ARRAY[]::uuid[]))
  ),
  grouped AS (
    SELECT c.api_id,
           count(*)::integer AS calls_count,
           round(avg(c.latency_ms))::integer AS avg_latency,
           round((count(*) FILTER (WHERE c.success)::numeric / count(*)::numeric) * 100)::integer AS success_rate,
           max(c.created_at) AS last_called
    FROM public.api_calls c
    JOIN requested_apis a ON a.id = c.api_id
    GROUP BY c.api_id
  )
  SELECT jsonb_build_object(
    'groups', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'api_id', g.api_id,
        'api_name', a.name,
        'count', g.calls_count,
        'avgLatency', g.avg_latency,
        'successRate', g.success_rate,
        'lastCalled', g.last_called,
        'calls', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', recent.id,
            'created_at', recent.created_at,
            'latency_ms', recent.latency_ms,
            'success', recent.success
          ) ORDER BY recent.created_at DESC, recent.id DESC)
          FROM (
            SELECT c.id, c.created_at, c.latency_ms, c.success
            FROM public.api_calls c
            WHERE c.api_id = g.api_id
            ORDER BY c.created_at DESC, c.id DESC
            LIMIT greatest(1, least(coalesce(p_recent_per_api, 20), 50))
          ) recent
        ), '[]'::jsonb)
      ) ORDER BY g.last_called DESC, g.api_id DESC)
      FROM grouped g
      JOIN requested_apis a ON a.id = g.api_id
    ), '[]'::jsonb)
  );
$$;

-- Match the deployed Dashboard RPC ACL hardening: no client role can invoke
-- these owner-authorized functions directly; the server service role only is
-- retained for the authenticated route handlers.
REVOKE ALL ON FUNCTION public.dashboard_seller_statistics_for_apis(text, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.dashboard_seller_earnings_for_apis(text, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.dashboard_seller_call_groups_for_apis(text, uuid[], integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_seller_statistics_for_apis(text, uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.dashboard_seller_earnings_for_apis(text, uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.dashboard_seller_call_groups_for_apis(text, uuid[], integer) TO service_role;

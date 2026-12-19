-- Isolated dashboard read model. This file is intentionally not applied by
-- this validation run. Production approval and a separate migration window
-- are required before enabling DASHBOARD_READ_AGGREGATES_ENABLED.

CREATE OR REPLACE FUNCTION public.dashboard_seller_statistics(p_seller_wallet text)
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
  purchase_totals AS (
    SELECT p.api_id,
           count(*)::integer AS calls,
           coalesce(sum(p.amount_usdc), 0)::numeric AS gross,
           coalesce(sum(p.seller_share_usdc), 0)::numeric AS seller_share
    FROM public.purchases p
    JOIN seller_apis a ON a.id = p.api_id
    GROUP BY p.api_id
  ),
  totals AS (
    SELECT coalesce(sum(p.amount_usdc), 0)::numeric AS gross,
           coalesce(sum(p.seller_share_usdc), 0)::numeric AS seller_share
    FROM public.purchases p
    JOIN seller_apis a ON a.id = p.api_id
  ),
  reserved AS (
    SELECT coalesce(sum(amount_usdc), 0)::numeric AS amount
    FROM public.seller_withdrawals
    WHERE lower(seller_wallet) = lower(p_seller_wallet)
      AND status IN ('pending_mint', 'submission_unknown', 'mint_unknown', 'minted', 'failed')
  ),
  earnings_page AS (
    SELECT p.api_id, p.calls, p.gross, a.name
    FROM purchase_totals p
    JOIN seller_apis a ON a.id = p.api_id
    ORDER BY a.name, a.id
    LIMIT 101
  )
  SELECT jsonb_build_object(
    'total_earnings', (SELECT gross FROM totals),
    'accumulated_share', (SELECT seller_share FROM totals),
    'in_flight_withdrawals', (SELECT amount FROM reserved),
    'withdrawable_balance', (SELECT seller_share FROM totals) - (SELECT amount FROM reserved),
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
      FROM (
        SELECT api_id, calls, gross
        FROM earnings_page
        LIMIT 100
      ) p
      JOIN seller_apis a ON a.id = p.api_id
    ), '[]'::jsonb),
    'earnings_by_api_page', jsonb_build_object(
      'page', 1,
      'limit', 100,
      'has_more', (SELECT count(*) > 100 FROM purchase_totals),
      'next_page', CASE WHEN (SELECT count(*) > 100 FROM purchase_totals) THEN 2 ELSE NULL END
    ),
    'earnings_by_api_total_count', (SELECT count(*)::integer FROM purchase_totals)
  );
$$;

CREATE OR REPLACE FUNCTION public.dashboard_seller_earnings_by_api(
  p_seller_wallet text,
  p_page integer DEFAULT 1,
  p_limit integer DEFAULT 100
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  WITH bounds AS (
    SELECT greatest(1, least(coalesce(p_page, 1), 1000)) AS page,
           greatest(1, least(coalesce(p_limit, 100), 100)) AS page_limit
  ),
  seller_apis AS MATERIALIZED (
    SELECT id, name
    FROM public.api_listings
    WHERE lower(seller_wallet) = lower(p_seller_wallet)
  ),
  purchase_totals AS MATERIALIZED (
    SELECT p.api_id,
           count(*)::integer AS calls,
           coalesce(sum(p.amount_usdc), 0)::numeric AS gross
    FROM public.purchases p
    JOIN seller_apis a ON a.id = p.api_id
    GROUP BY p.api_id
  ),
  page_rows AS (
    SELECT p.api_id, p.calls, p.gross, a.name
    FROM purchase_totals p
    JOIN seller_apis a ON a.id = p.api_id
    CROSS JOIN bounds b
    ORDER BY a.name, a.id
    OFFSET ((SELECT page - 1 FROM bounds) * (SELECT page_limit FROM bounds))
    LIMIT ((SELECT page_limit FROM bounds) + 1)
  ),
  visible_rows AS (
    SELECT p.api_id, p.calls, p.gross, p.name
    FROM page_rows p
    LIMIT (SELECT page_limit FROM bounds)
  )
  SELECT jsonb_build_object(
    'earnings_by_api', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'api_id', api_id,
        'api_name', name,
        'total', gross,
        'calls', calls
      ) ORDER BY name, api_id)
      FROM visible_rows
    ), '[]'::jsonb),
    'earnings_by_api_page', jsonb_build_object(
      'page', (SELECT page FROM bounds),
      'limit', (SELECT page_limit FROM bounds),
      'has_more', (SELECT count(*) > (SELECT page_limit FROM bounds) FROM page_rows),
      'next_page', CASE
        WHEN (SELECT count(*) > (SELECT page_limit FROM bounds) FROM page_rows)
         AND (SELECT page FROM bounds) < 1000
        THEN (SELECT page + 1 FROM bounds)
        ELSE NULL
      END
    ),
    'earnings_by_api_total_count', (SELECT count(*)::integer FROM purchase_totals)
  );
$$;

CREATE OR REPLACE FUNCTION public.dashboard_seller_call_groups(
  p_seller_wallet text,
  p_after_last_called timestamptz DEFAULT NULL,
  p_after_api_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 100,
  p_recent_per_api integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  WITH seller_apis AS MATERIALIZED (
    SELECT id, name
    FROM public.api_listings
    WHERE lower(seller_wallet) = lower(p_seller_wallet)
  ),
  grouped AS (
    SELECT c.api_id,
           count(*)::integer AS calls_count,
           round(avg(c.latency_ms))::integer AS avg_latency,
           round((count(*) FILTER (WHERE c.success)::numeric / count(*)::numeric) * 100)::integer AS success_rate,
           max(c.created_at) AS last_called
    FROM public.api_calls c
    JOIN seller_apis a ON a.id = c.api_id
    GROUP BY c.api_id
  ),
  ranked_groups AS (
    SELECT g.*, row_number() OVER (ORDER BY g.last_called DESC, g.api_id DESC) AS group_rank
    FROM grouped g
    WHERE p_after_last_called IS NULL
       OR g.last_called < p_after_last_called
       OR (g.last_called = p_after_last_called AND g.api_id < p_after_api_id)
  ),
  page AS (
    SELECT *
    FROM ranked_groups
    ORDER BY last_called DESC, api_id DESC
    LIMIT greatest(1, least(coalesce(p_limit, 100), 100)) + 1
  ),
  visible_page AS (
    SELECT *
    FROM page
    WHERE group_rank <= greatest(1, least(coalesce(p_limit, 100), 100))
  ),
  group_json AS (
    SELECT jsonb_agg(jsonb_build_object(
      'api_id', g.api_id,
      'api_name', a.name,
      'count', g.calls_count,
      'avgLatency', g.avg_latency,
      'successRate', g.success_rate,
      'lastCalled', g.last_called,
      'calls', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'id', c.id,
          'created_at', c.created_at,
          'latency_ms', c.latency_ms,
          'success', c.success
        ) ORDER BY c.created_at DESC, c.id DESC)
        FROM (
          SELECT c.id, c.created_at, c.latency_ms, c.success
          FROM public.api_calls c
          WHERE c.api_id = g.api_id
          ORDER BY c.created_at DESC, c.id DESC
          LIMIT greatest(1, least(coalesce(p_recent_per_api, 20), 50))
        ) c
      ), '[]'::jsonb)
    ) ORDER BY g.last_called DESC, g.api_id DESC) AS groups
    FROM visible_page g
    JOIN seller_apis a ON a.id = g.api_id
  )
  SELECT jsonb_build_object(
    'groups', coalesce((SELECT groups FROM group_json), '[]'::jsonb),
    'has_more', (SELECT count(*) > greatest(1, least(coalesce(p_limit, 100), 100)) FROM page),
    'next_cursor', CASE
      WHEN (SELECT count(*) > greatest(1, least(coalesce(p_limit, 100), 100)) FROM page)
      THEN (
        SELECT jsonb_build_object('lastCalled', last_called, 'apiId', api_id)
        FROM visible_page
        ORDER BY last_called ASC, api_id ASC
        LIMIT 1
      )
      ELSE NULL
    END
  );
$$;

REVOKE ALL ON FUNCTION public.dashboard_seller_statistics(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.dashboard_seller_call_groups(text, timestamptz, uuid, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.dashboard_seller_earnings_by_api(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dashboard_seller_statistics(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.dashboard_seller_call_groups(text, timestamptz, uuid, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.dashboard_seller_earnings_by_api(text, integer, integer) TO service_role;



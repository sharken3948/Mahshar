-- Supabase projects may grant EXECUTE to anon/authenticated through default
-- privileges. Remove those explicit grants from the Dashboard read RPCs.
-- This correction does not recreate, replace, or alter any function body.

REVOKE EXECUTE ON FUNCTION public.dashboard_seller_statistics(text)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.dashboard_seller_earnings_by_api(text, integer, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.dashboard_seller_call_groups(text, timestamptz, uuid, integer, integer)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.dashboard_seller_statistics(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.dashboard_seller_earnings_by_api(text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.dashboard_seller_call_groups(text, timestamptz, uuid, integer, integer)
  TO service_role;

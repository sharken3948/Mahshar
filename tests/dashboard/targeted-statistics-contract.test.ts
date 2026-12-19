import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

test('targeted statistics SQL is bounded by requested IDs and service-role-only', () => {
  const sql = readFileSync('supabase/migrations/20261115000200_dashboard_targeted_statistics.sql', 'utf8')
  for (const name of ['dashboard_seller_statistics_for_apis', 'dashboard_seller_earnings_for_apis', 'dashboard_seller_call_groups_for_apis']) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}`))
    assert.match(sql, new RegExp(`${name}.*p_api_ids`, 's'))
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}`))
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}.*TO service_role`, 's'))
  }
  assert.match(sql, /id = ANY\(coalesce\(p_api_ids, ARRAY\[\]::uuid\[\]\)\)/)
  assert.match(sql, /LIMIT greatest\(1, least\(coalesce\(p_recent_per_api, 20\), 50\)\)/)
  assert.doesNotMatch(sql, /SECURITY DEFINER/i)
})

test('Dashboard no longer auto-loads every earnings page and forwards selected APIs', () => {
  const source = readFileSync('src/app/dashboard/dashboard-workspace.tsx', 'utf8')
  assert.doesNotMatch(source, /loadAllDashboardEarningsByApiPages/)
  assert.match(source, /appendApiIds\(sellerCallParams, readOnlyApisRef\.current\.map\(api => api\.id\)\)/)
  assert.match(source, /fetchSellerCalls\(displayedApiIds\)/)
})

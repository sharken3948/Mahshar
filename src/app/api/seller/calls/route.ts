import { withWalletSession } from '@/lib/marketplace/server'
import { assertWalletClaim } from '@/lib/marketplace/operation-authorization'
import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { boundedLimit, decodeSellerCallCursor, encodeSellerCallCursor, DASHBOARD_CALL_GROUP_PAGE_SIZE, DASHBOARD_RECENT_CALLS_PER_API, requestedApiIds } from '@/lib/dashboard-read-access'

export const runtime = 'nodejs'

const CALL_QUERY_CHUNK = 100

interface ApiCallRow {
  id: string
  api_id: string
  created_at: string
  latency_ms: number
  success: boolean
}

interface ApiListingRow {
  id: string
  name: string
}

export const GET = withWalletSession(async (request: NextRequest, sellerWallet: string) => {
  const { searchParams } = new URL(request.url)
  assertWalletClaim(searchParams.get('seller_wallet'), sellerWallet)

  const supabase = createServiceClient()
  const explicitApiIds = searchParams.has('api_ids')
  const apiIds = requestedApiIds(searchParams.getAll('api_ids'))
  if (apiIds === null) return NextResponse.json({ error: 'Too many or invalid API IDs' }, { status: 400 })
  if (explicitApiIds && apiIds.length === 0) return NextResponse.json({ groups: [] })

  if (process.env.DASHBOARD_READ_AGGREGATES_ENABLED === 'true' && searchParams.get('recent') === '1') {
    if (explicitApiIds) {
      const { data: grouped, error: groupedError } = await supabase.rpc('dashboard_seller_call_groups_for_apis', {
        p_seller_wallet: sellerWallet,
        p_api_ids: apiIds,
        p_recent_per_api: DASHBOARD_RECENT_CALLS_PER_API,
      })
      if (groupedError || !grouped || typeof grouped !== 'object' || Array.isArray(grouped)) {
        return NextResponse.json({ error: 'Seller activity unavailable' }, { status: 503 })
      }
      const payload = grouped as { groups?: unknown }
      if (!Array.isArray(payload.groups)) return NextResponse.json({ error: 'Seller activity unavailable' }, { status: 503 })
      return NextResponse.json({ groups: payload.groups, has_more: false, next_cursor: null })
    }
    const cursor = decodeSellerCallCursor(searchParams.get('cursor'))
    if (searchParams.get('cursor') && !cursor) return NextResponse.json({ error: 'Invalid seller activity cursor' }, { status: 400 })
    const { data, error } = await supabase.rpc('dashboard_seller_call_groups', {
      p_seller_wallet: sellerWallet,
      p_after_last_called: cursor?.lastCalled ?? null,
      p_after_api_id: cursor?.apiId ?? null,
      p_limit: boundedLimit(searchParams.get('limit'), DASHBOARD_CALL_GROUP_PAGE_SIZE, DASHBOARD_CALL_GROUP_PAGE_SIZE),
      p_recent_per_api: DASHBOARD_RECENT_CALLS_PER_API,
    })
    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      return NextResponse.json({ error: 'Seller activity unavailable' }, { status: 503 })
    }
    const payload = data as { groups?: unknown; has_more?: unknown; next_cursor?: unknown }
    const next = payload.next_cursor && typeof payload.next_cursor === 'object' && !Array.isArray(payload.next_cursor)
      ? payload.next_cursor as { lastCalled?: unknown; apiId?: unknown }
      : null
    const nextCursor = typeof next?.lastCalled === 'string' && typeof next?.apiId === 'string'
      ? encodeSellerCallCursor({ lastCalled: next.lastCalled, apiId: next.apiId })
      : null
    if (!Array.isArray(payload.groups)) return NextResponse.json({ error: 'Seller activity unavailable' }, { status: 503 })
    return NextResponse.json({
      groups: payload.groups,
      has_more: payload.has_more === true,
      next_cursor: nextCursor,
    })
  }

  let listingsQuery = supabase
    .from('api_listings')
    .select('id, name')
    .ilike('seller_wallet', sellerWallet)
  if (explicitApiIds) listingsQuery = listingsQuery.in('id', apiIds)
  const { data: listings, error: listingsError } = await listingsQuery

  if (listingsError) return NextResponse.json({ error: listingsError.message }, { status: 500 })
  if (!listings || listings.length === 0) return NextResponse.json({ groups: [] })

  const rows = listings as ApiListingRow[]
  const listingApiIds = rows.map(l => l.id)
  const nameMap = Object.fromEntries(rows.map(l => [l.id, l.name]))

  const chunks = Array.from({ length: Math.ceil(listingApiIds.length / CALL_QUERY_CHUNK) }, (_, index) =>
    listingApiIds.slice(index * CALL_QUERY_CHUNK, (index + 1) * CALL_QUERY_CHUNK))
  const callResults = await Promise.all(chunks.map(ids => supabase
    .from('api_calls')
    .select('id, api_id, created_at, latency_ms, success')
    .in('api_id', ids)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })))

  if (callResults.some(result => result.error)) return NextResponse.json({ error: 'Seller activity unavailable' }, { status: 500 })
  const calls = callResults.flatMap(result => (result.data ?? []) as unknown as ApiCallRow[])
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
  if (!calls || calls.length === 0) return NextResponse.json({ groups: [] })

  const map = new Map<string, ApiCallRow[]>()
  for (const call of calls as ApiCallRow[]) {
    if (!map.has(call.api_id)) map.set(call.api_id, [])
    map.get(call.api_id)!.push(call)
  }

  const groups = Array.from(map.entries()).map(([apiId, grp]) => ({
    api_id: apiId,
    api_name: nameMap[apiId] ?? 'Unknown',
    count: grp.length,
    avgLatency: Math.round(grp.reduce((s, c) => s + c.latency_ms, 0) / grp.length),
    successRate: Math.round((grp.filter(c => c.success).length / grp.length) * 100),
    lastCalled: grp[0].created_at,
    calls: grp.map(c => ({
      id: c.id,
      created_at: c.created_at,
      latency_ms: c.latency_ms,
      success: c.success,
    })),
  }))

  return NextResponse.json({ groups })
})

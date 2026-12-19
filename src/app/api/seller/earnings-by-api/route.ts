import { NextRequest, NextResponse } from 'next/server'
import { withWalletSession } from '@/lib/marketplace/server'
import { assertWalletClaim } from '@/lib/marketplace/operation-authorization'
import { createServiceClient } from '@/lib/supabase/server'
import {
  aggregateSellerStatistics,
  paginateSellerEarningsByApi,
  SELLER_EARNINGS_BY_API_PAGE_SIZE,
  type SellerPurchaseRow,
} from '@/lib/marketplace/seller-statistics'
import { boundedLimit, boundedPage, DASHBOARD_API_STATS_PAGE_SIZE, requestedApiIds } from '@/lib/dashboard-read-access'

export const runtime = 'nodejs'

const PURCHASE_QUERY_CHUNK = 100

/** Owner-authorized, bounded seller earnings breakdown by API. */
export const GET = withWalletSession(async (request: NextRequest, sellerWallet: string) => {
  const { searchParams } = new URL(request.url)
  assertWalletClaim(searchParams.get('seller_wallet'), sellerWallet)
  const explicitApiIds = searchParams.has('api_ids')
  const apiIds = requestedApiIds(searchParams.getAll('api_ids'))
  if (apiIds === null) return NextResponse.json({ error: 'Too many or invalid API IDs' }, { status: 400 })
  const page = boundedPage(searchParams.get('page'), 1, 1000)
  const limit = boundedLimit(searchParams.get('limit'), SELLER_EARNINGS_BY_API_PAGE_SIZE, SELLER_EARNINGS_BY_API_PAGE_SIZE)
  const supabase = createServiceClient()

  if (explicitApiIds && apiIds.length === 0) {
    return NextResponse.json({
      earnings_by_api: [],
      earnings_by_api_page: { page: 1, limit: DASHBOARD_API_STATS_PAGE_SIZE, has_more: false, next_page: null },
      earnings_by_api_total_count: 0,
    }, { headers: { 'Cache-Control': 'no-store' } })
  }

  if (process.env.DASHBOARD_READ_AGGREGATES_ENABLED === 'true' && explicitApiIds) {
    const { data, error } = await supabase.rpc('dashboard_seller_earnings_for_apis', {
      p_seller_wallet: sellerWallet,
      p_api_ids: apiIds,
    })
    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 503 })
    }
    const payload = data as Record<string, unknown>
    if (!Array.isArray(payload.earnings_by_api)
      || !payload.earnings_by_api_page || typeof payload.earnings_by_api_page !== 'object') {
      return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 503 })
    }
    return NextResponse.json(payload, { headers: { 'Cache-Control': 'no-store' } })
  }

  if (process.env.DASHBOARD_READ_AGGREGATES_ENABLED === 'true') {
    const { data, error } = await supabase.rpc('dashboard_seller_earnings_by_api', {
      p_seller_wallet: sellerWallet,
      p_page: page,
      p_limit: limit,
    })
    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 503 })
    }
    const payload = data as Record<string, unknown>
    if (!Array.isArray(payload.earnings_by_api)
      || !payload.earnings_by_api_page || typeof payload.earnings_by_api_page !== 'object') {
      return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 503 })
    }
    return NextResponse.json(payload, { headers: { 'Cache-Control': 'no-store' } })
  }

  let apisQuery = supabase
    .from('api_listings')
    .select('id, name')
    .ilike('seller_wallet', sellerWallet)
  if (explicitApiIds) apisQuery = apisQuery.in('id', apiIds)
  const { data: apis, error: apisError } = await apisQuery
  if (apisError) return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 500 })

  const apiRows = (apis ?? []) as Array<{ id: string; name: string }>
  const listingApiIds = apiRows.map(api => api.id)
  if (listingApiIds.length === 0) {
    return NextResponse.json(paginateSellerEarningsByApi([], page, limit), { headers: { 'Cache-Control': 'no-store' } })
  }

  const chunks = Array.from({ length: Math.ceil(listingApiIds.length / PURCHASE_QUERY_CHUNK) }, (_, index) =>
    listingApiIds.slice(index * PURCHASE_QUERY_CHUNK, (index + 1) * PURCHASE_QUERY_CHUNK))
  const purchaseResults = await Promise.all(chunks.map(ids => supabase
    .from('purchases')
    .select('id, amount_usdc, seller_share_usdc, api_id')
    .in('api_id', ids)))
  if (purchaseResults.some(result => result.error)) {
    return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 500 })
  }

  const statistics = aggregateSellerStatistics(
    purchaseResults.flatMap(result => (result.data ?? []) as unknown as SellerPurchaseRow[]),
    [],
    new Map(apiRows.map(api => [api.id, api.name])),
  )
  return NextResponse.json(
    paginateSellerEarningsByApi(statistics.earnings_by_api, page, limit),
    { headers: { 'Cache-Control': 'no-store' } },
  )
})

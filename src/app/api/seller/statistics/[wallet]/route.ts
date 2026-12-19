import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { aggregateSellerStatistics, paidCallCount, paginateSellerEarningsByApi, SELLER_EARNINGS_BY_API_PAGE_SIZE, type SellerPurchaseRow, type SellerWithdrawalRow } from '@/lib/marketplace/seller-statistics'
import { PUBLIC_LISTING_COLUMNS, publicListing } from '@/lib/marketplace/public-listing'
import { withWalletSession } from '@/lib/marketplace/server'
import { assertWalletClaim } from '@/lib/marketplace/operation-authorization'
import { boundedLimit, boundedPage, DASHBOARD_API_STATS_PAGE_SIZE, DASHBOARD_LISTING_PAGE_SIZE, requestedApiIds } from '@/lib/dashboard-read-access'

export const runtime = 'nodejs'

type Context = { params: Promise<{ wallet: string }> }
type ListingPage = { page: number; limit: number; offset: number }
type Row = Record<string, unknown>

const PURCHASE_QUERY_CHUNK = 100

function listingPageFrom(request: NextRequest, aggregatesEnabled: boolean): ListingPage | null {
  const { searchParams } = new URL(request.url)
  const explicitlyPaged = searchParams.has('listing_page') || searchParams.has('listing_limit')
  if (!explicitlyPaged && !aggregatesEnabled) return null
  const limit = boundedLimit(searchParams.get('listing_limit'), DASHBOARD_LISTING_PAGE_SIZE, DASHBOARD_LISTING_PAGE_SIZE)
  const page = boundedPage(searchParams.get('listing_page'), 1, 1000)
  return { page, limit, offset: (page - 1) * limit }
}

async function readSellerListings(
  supabase: ReturnType<typeof createServiceClient>,
  sellerWallet: string,
  page: ListingPage | null,
  apiIds: string[] | null,
) {
  if (apiIds) {
    return await supabase
      .from('api_listings')
      .select(PUBLIC_LISTING_COLUMNS)
      .ilike('seller_wallet', sellerWallet)
      .in('id', apiIds)
      .order('created_at', { ascending: false })
  }
  if (!page) {
    return await supabase
      .from('api_listings')
      .select(PUBLIC_LISTING_COLUMNS)
      .ilike('seller_wallet', sellerWallet)
      .order('created_at', { ascending: false })
  }
  return await supabase
    .from('api_listings')
    .select(PUBLIC_LISTING_COLUMNS)
    .ilike('seller_wallet', sellerWallet)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(page.offset, page.offset + page.limit)
}

function listingPageMeta(rows: Row[], page: ListingPage | null) {
  if (!page) return undefined
  return {
    page: page.page,
    limit: page.limit,
    has_more: rows.length > page.limit,
    next_page: rows.length > page.limit ? page.page + 1 : null,
  }
}

function numeric(value: unknown) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function emptyStatistics() {
  return {
    total_earnings: 0,
    accumulated_share: 0,
    in_flight_withdrawals: 0,
    withdrawable_balance: 0,
    earnings_by_api: [],
    earnings_by_api_page: { page: 1, limit: SELLER_EARNINGS_BY_API_PAGE_SIZE, has_more: false, next_page: null },
    earnings_by_api_total_count: 0,
    total_calls: 0,
    listing_count: 0,
    active_listing_count: 0,
  }
}

/**
 * Owner-authorized seller summary keyed by a public wallet address.
 *
 * When the approved read model is enabled, the database performs the exact
 * ledger aggregation and this route transfers only one bounded listing page.
 * The legacy path remains available while the migration/flag rollout is
 * pending, but chunks purchase filters so a large seller cannot create an
 * oversized PostgREST URL.
 */
export const GET = withWalletSession(async (request: NextRequest, authorizedWallet: string, { params }: Context) => {
  const { wallet: walletParam } = await params
  let sellerWallet: string
  try {
    sellerWallet = decodeURIComponent(walletParam).toLowerCase()
  } catch {
    return NextResponse.json({ error: 'Invalid seller wallet' }, { status: 400 })
  }
  assertWalletClaim(sellerWallet, authorizedWallet)

  const aggregatesEnabled = process.env.DASHBOARD_READ_AGGREGATES_ENABLED === 'true'
  const { searchParams } = new URL(request.url)
  const explicitApiIds = searchParams.has('api_ids')
  const apiIds = requestedApiIds(searchParams.getAll('api_ids'))
  if (apiIds === null || (explicitApiIds && apiIds.length > DASHBOARD_API_STATS_PAGE_SIZE)) {
    return NextResponse.json({ error: 'Too many or invalid API IDs' }, { status: 400 })
  }
  const selectedApiIds = explicitApiIds ? apiIds : null
  const page = selectedApiIds ? null : listingPageFrom(request, aggregatesEnabled)
  const supabase = createServiceClient()
  const { data: listings, error: listingsError } = await readSellerListings(supabase, sellerWallet, page, selectedApiIds)
  if (listingsError) return NextResponse.json({ error: 'Seller listings unavailable' }, { status: 500 })

  const rawListings = (listings ?? []) as unknown as Row[]
  const safeListings = rawListings.slice(0, page?.limit ?? rawListings.length).map(publicListing)
  const pagination = listingPageMeta(rawListings, page)

  if (aggregatesEnabled) {
    const requestedIds = selectedApiIds ?? safeListings.map(listing => String(listing.id))
    const { data: aggregate, error: aggregateError } = await supabase.rpc('dashboard_seller_statistics_for_apis', {
      p_seller_wallet: sellerWallet,
      p_api_ids: requestedIds,
    })
    if (aggregateError || !aggregate || typeof aggregate !== 'object' || Array.isArray(aggregate)) {
      return NextResponse.json({ error: 'Seller statistics unavailable' }, { status: 503 })
    }
    const summary = aggregate as Record<string, unknown>
    const values = ['total_earnings', 'accumulated_share', 'in_flight_withdrawals', 'withdrawable_balance', 'total_calls', 'listing_count', 'active_listing_count']
      .map(key => [key, numeric(summary[key])] as const)
    if (values.some(([, value]) => value === null) || !Array.isArray(summary.earnings_by_api)) {
      return NextResponse.json({ error: 'Seller statistics unavailable' }, { status: 503 })
    }
    const result = Object.fromEntries(values) as Record<string, number>
    const aggregateEarnings = Array.isArray(summary.earnings_by_api)
      ? summary.earnings_by_api as Array<{ api_id: string; api_name: string; total: number; calls: number }>
      : []
    const earningsPage = {
      earnings_by_api: aggregateEarnings,
      earnings_by_api_page: { page: 1, limit: DASHBOARD_API_STATS_PAGE_SIZE, has_more: false, next_page: null },
      earnings_by_api_total_count: aggregateEarnings.length,
    }
    return NextResponse.json({
      total_earnings: result.total_earnings,
      accumulated_share: result.accumulated_share,
      in_flight_withdrawals: result.in_flight_withdrawals,
      withdrawable_balance: result.withdrawable_balance,
      total_calls: result.total_calls,
      listing_count: result.listing_count,
      active_listing_count: result.active_listing_count,
      ...earningsPage,
      listings: safeListings,
      ...(pagination ? { listings_page: pagination } : {}),
    }, { headers: { 'Cache-Control': 'no-store' } })
  }

  let sellerRows: Row[] = rawListings
  if (page) {
    const { data: allSellerRows, error: allSellerRowsError } = await supabase
      .from('api_listings')
      .select('id, name, is_active')
      .ilike('seller_wallet', sellerWallet)
    if (allSellerRowsError) return NextResponse.json({ error: 'Seller listings unavailable' }, { status: 500 })
    sellerRows = (allSellerRows ?? []) as unknown as Row[]
  }

  const listingApiIds = sellerRows.map(row => String(row.id)).filter(Boolean)
  if (listingApiIds.length === 0) {
    return NextResponse.json({
      ...emptyStatistics(),
      listings: safeListings,
      ...(pagination ? { listings_page: pagination } : {}),
    }, { headers: { 'Cache-Control': 'no-store' } })
  }

  const chunks = Array.from({ length: Math.ceil(listingApiIds.length / PURCHASE_QUERY_CHUNK) }, (_, index) =>
    listingApiIds.slice(index * PURCHASE_QUERY_CHUNK, (index + 1) * PURCHASE_QUERY_CHUNK))
  const [purchaseResults, withdrawalsResult] = await Promise.all([
    Promise.all(chunks.map(ids => supabase
      .from('purchases')
      .select('id, amount_usdc, seller_share_usdc, api_id')
      .in('api_id', ids))),
    supabase
      .from('seller_withdrawals')
      .select('amount_usdc, status')
      .ilike('seller_wallet', sellerWallet),
  ])
  if (purchaseResults.some(result => result.error) || withdrawalsResult.error) {
    return NextResponse.json({ error: 'Seller statistics unavailable' }, { status: 500 })
  }

  const statistics = aggregateSellerStatistics(
    purchaseResults.flatMap(result => (result.data ?? []) as unknown as SellerPurchaseRow[]),
    (withdrawalsResult.data ?? []) as SellerWithdrawalRow[],
    new Map(sellerRows.map(row => [String(row.id), String(row.name ?? 'Unknown')])),
  )
  const earningsPage = paginateSellerEarningsByApi(statistics.earnings_by_api)
  return NextResponse.json({
    ...statistics,
    total_calls: paidCallCount(statistics),
    ...earningsPage,
    listing_count: sellerRows.length,
    active_listing_count: sellerRows.filter(row => row.is_active === true).length,
    listings: safeListings,
    ...(pagination ? { listings_page: pagination } : {}),
  }, { headers: { 'Cache-Control': 'no-store' } })
})


import { withWalletSession } from '@/lib/marketplace/server'
import { assertWalletClaim } from '@/lib/marketplace/operation-authorization'
import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { aggregateSellerStatistics, paginateSellerEarningsByApi, SELLER_EARNINGS_BY_API_PAGE_SIZE, type SellerPurchaseRow, type SellerWithdrawalRow } from '@/lib/marketplace/seller-statistics'
import { boundedLimit, boundedPage } from '@/lib/dashboard-read-access'

export const runtime = 'nodejs'

export const GET = withWalletSession(async (request: NextRequest, sellerWallet: string) => {
  const { searchParams } = new URL(request.url)
  assertWalletClaim(searchParams.get('seller_wallet'), sellerWallet)

  const supabase = createServiceClient()
  const earningsPageNumber = boundedPage(searchParams.get('earnings_page'), 1, 1000)
  const earningsPageLimit = boundedLimit(searchParams.get('earnings_limit'), SELLER_EARNINGS_BY_API_PAGE_SIZE, SELLER_EARNINGS_BY_API_PAGE_SIZE)

  // The aggregate-enabled path keeps the detailed response contract while
  // bounding both payout and withdrawal history. Totals still come from the
  // same immutable purchase ledger function used by seller statistics.
  if (process.env.DASHBOARD_READ_AGGREGATES_ENABLED === 'true') {
    const page = boundedPage(searchParams.get('history_page'), 1, 1000)
    const limit = boundedLimit(searchParams.get('history_limit'), 50, 50)
    const offset = (page - 1) * limit
    const [aggregateResult, payoutsResult, withdrawalsResult] = await Promise.all([
      supabase.rpc('dashboard_seller_statistics', { p_seller_wallet: sellerWallet }),
      supabase.from('purchases')
        .select('id, amount_usdc, seller_share_usdc, api_id, buyer_wallet, created_at, api_listings!inner(name)')
        .eq('api_listings.seller_wallet', sellerWallet)
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .range(offset, offset + limit),
      supabase.from('seller_withdrawals')
        .select('id, amount_usdc, net_amount_usdc, gas_cost_usdc, status, mint_tx_hash, created_at, minted_at')
        .ilike('seller_wallet', sellerWallet)
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .range(offset, offset + limit),
    ])
    if (aggregateResult.error || !aggregateResult.data || typeof aggregateResult.data !== 'object' || Array.isArray(aggregateResult.data)
      || payoutsResult.error || withdrawalsResult.error) {
      return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 503 })
    }
    const aggregate = aggregateResult.data as Record<string, unknown>
    const summaryKeys = ['total_earnings', 'accumulated_share', 'in_flight_withdrawals', 'withdrawable_balance']
    const summary = Object.fromEntries(summaryKeys.map(key => [key, Number(aggregate[key])]))
    if (summaryKeys.some(key => !Number.isFinite(summary[key])) || !Array.isArray(aggregate.earnings_by_api)) {
      return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 503 })
    }
    let earningsByApi: Record<string, unknown>
    if (earningsPageNumber === 1 && aggregate.earnings_by_api_page && typeof aggregate.earnings_by_api_page === 'object') {
      earningsByApi = {
        earnings_by_api: aggregate.earnings_by_api,
        earnings_by_api_page: aggregate.earnings_by_api_page,
        earnings_by_api_total_count: aggregate.earnings_by_api_total_count ?? aggregate.earnings_by_api.length,
      }
    } else if (earningsPageNumber === 1) {
      earningsByApi = paginateSellerEarningsByApi(aggregate.earnings_by_api as Array<{ api_id: string; api_name: string; total: number; calls: number }>, 1, earningsPageLimit)
    } else {
      const pageResult = await supabase.rpc('dashboard_seller_earnings_by_api', {
        p_seller_wallet: sellerWallet,
        p_page: earningsPageNumber,
        p_limit: earningsPageLimit,
      })
      if (pageResult.error || !pageResult.data || typeof pageResult.data !== 'object' || Array.isArray(pageResult.data)) {
        return NextResponse.json({ error: 'Seller earnings unavailable' }, { status: 503 })
      }
      earningsByApi = pageResult.data as Record<string, unknown>
    }
    const payouts = (payoutsResult.data ?? []) as unknown as Record<string, unknown>[]
    const withdrawals = (withdrawalsResult.data ?? []) as unknown as Record<string, unknown>[]
    return NextResponse.json({
      ...summary,
      ...earningsByApi,
      payouts: payouts.slice(0, limit).map(row => {
        const listing = Array.isArray(row.api_listings) ? row.api_listings[0] : row.api_listings
        return {
          id: row.id,
          api_name: listing && typeof listing === 'object' ? (listing as Record<string, unknown>).name ?? 'Unknown' : 'Unknown',
          buyer_wallet: row.buyer_wallet,
          amount_usdc: row.amount_usdc,
          seller_share_usdc: row.seller_share_usdc,
          created_at: row.created_at,
        }
      }),
      withdrawals: withdrawals.slice(0, limit),
      payouts_page: { page, limit, has_more: payouts.length > limit, next_page: payouts.length > limit ? page + 1 : null },
      withdrawals_page: { page, limit, has_more: withdrawals.length > limit, next_page: withdrawals.length > limit ? page + 1 : null },
    })
  }

  const { data: apis, error: apisError } = await supabase
    .from('api_listings')
    .select('id, name')
    .ilike('seller_wallet', sellerWallet)

  if (apisError) return NextResponse.json({ error: apisError.message }, { status: 500 })

  const apiIds = (apis ?? []).map(a => a.id)
  if (apiIds.length === 0) {
    return NextResponse.json({
      total_earnings: 0,
      accumulated_share: 0,
      in_flight_withdrawals: 0,
      withdrawable_balance: 0,
      ...paginateSellerEarningsByApi([]),
      payouts: [],
      withdrawals: [],
    })
  }

  const { data: purchases, error: purchasesError } = await supabase
    .from('purchases')
    .select('id, amount_usdc, seller_share_usdc, api_id, buyer_wallet, created_at')
    .in('api_id', apiIds)
    .order('created_at', { ascending: false })

  if (purchasesError) return NextResponse.json({ error: purchasesError.message }, { status: 500 })

  const { data: withdrawals, error: withdrawalsError } = await supabase
    .from('seller_withdrawals')
    .select('id, amount_usdc, net_amount_usdc, gas_cost_usdc, status, mint_tx_hash, created_at, minted_at')
    .ilike('seller_wallet', sellerWallet)
    .order('created_at', { ascending: false })

  if (withdrawalsError) return NextResponse.json({ error: withdrawalsError.message }, { status: 500 })

  const nameById = new Map(apis.map(a => [a.id, a.name]))
  const statistics = aggregateSellerStatistics(
    (purchases ?? []) as SellerPurchaseRow[],
    (withdrawals ?? []) as SellerWithdrawalRow[],
    nameById,
  )

  return NextResponse.json({
    ...statistics,
    ...paginateSellerEarningsByApi(statistics.earnings_by_api, earningsPageNumber, earningsPageLimit),
    payouts: (purchases ?? []).map(p => ({
      id: p.id,
      api_name: nameById.get(p.api_id) ?? 'Unknown',
      buyer_wallet: p.buyer_wallet,
      amount_usdc: p.amount_usdc,
      seller_share_usdc: p.seller_share_usdc,
      created_at: p.created_at,
    })),
    withdrawals: withdrawals ?? [],
  })
})

import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { withWalletSession } from '@/lib/marketplace/server'
import { assertWalletClaim } from '@/lib/marketplace/operation-authorization'
import { PUBLIC_LISTING_COLUMNS, publicListing } from '@/lib/marketplace/public-listing'
import { boundedLimit, boundedPage, DASHBOARD_LISTING_PAGE_SIZE } from '@/lib/dashboard-read-access'

export const runtime = 'nodejs'

export const GET = withWalletSession(async (request: NextRequest, sellerWallet: string) => {
  const { searchParams } = new URL(request.url)
  assertWalletClaim(searchParams.get('seller_wallet'), sellerWallet)
  const page = boundedPage(searchParams.get('page'), 1, 1000)
  const limit = boundedLimit(searchParams.get('limit'), DASHBOARD_LISTING_PAGE_SIZE, DASHBOARD_LISTING_PAGE_SIZE)
  const supabase = createServiceClient()
  const { data, error } = await supabase
    .from('api_listings')
    .select(PUBLIC_LISTING_COLUMNS)
    .ilike('seller_wallet', sellerWallet)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range((page - 1) * limit, page * limit)

  if (error) return NextResponse.json({ error: 'Seller listings unavailable' }, { status: 500 })
  const rows = (data ?? []) as unknown as Record<string, unknown>[]
  const hasMore = rows.length > limit
  return NextResponse.json({
    listings: rows.slice(0, limit).map(publicListing),
    page,
    limit,
    has_more: hasMore,
    next_page: hasMore ? page + 1 : null,
  }, { headers: { 'Cache-Control': 'no-store' } })
})



import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { withWalletSession } from '@/lib/marketplace/server'
import { assertWalletClaim } from '@/lib/marketplace/operation-authorization'
import { PUBLIC_LISTING_COLUMNS, publicListing } from '@/lib/marketplace/public-listing'
import { notDeleted } from '@/lib/marketplace/listing-deletion'
import { boundedLimit, boundedPage, DASHBOARD_LISTING_PAGE_SIZE } from '@/lib/dashboard-read-access'
import { clampPage, escapeLikePattern, MAX_SELLER_LISTING_PAGE_SIZE, MAX_SELLER_LISTING_SEARCH_LENGTH, pageCount, sellerListingStatus } from '@/lib/seller-listings'

export const runtime = 'nodejs'

/** One owner-authorized page of listings, active or not, with the exact filtered total. */
export const GET = withWalletSession(async (request: NextRequest, sellerWallet: string) => {
  const { searchParams } = new URL(request.url)
  assertWalletClaim(searchParams.get('seller_wallet'), sellerWallet)
  const limit = boundedLimit(searchParams.get('limit'), DASHBOARD_LISTING_PAGE_SIZE, MAX_SELLER_LISTING_PAGE_SIZE)
  const requestedPage = boundedPage(searchParams.get('page'), 1, Number.MAX_SAFE_INTEGER)
  const search = (searchParams.get('q') ?? '').trim()
  const status = sellerListingStatus(searchParams.get('status'))
  if (status === null) return NextResponse.json({ error: 'Invalid status filter' }, { status: 400 })
  if (search.length > MAX_SELLER_LISTING_SEARCH_LENGTH) return NextResponse.json({ error: 'Search text is too long' }, { status: 400 })

  const supabase = createServiceClient()
  const matching = (columns: string, hideDeleted: boolean, options?: { count: 'exact' }) => {
    let query = supabase.from('api_listings').select(columns, options).ilike('seller_wallet', sellerWallet)
    if (hideDeleted) query = query.is('deleted_at', null)
    if (search) query = query.ilike('name', `%${escapeLikePattern(search)}%`)
    if (status === 'active') query = query.eq('is_active', true)
    if (status === 'inactive') query = query.eq('is_active', false)
    return query
  }

  // Count first: PostgREST rejects a range past the end, and deleting or
  // deactivating rows can leave the caller on a page that no longer exists.
  const { count, error: countError } = await notDeleted(hideDeleted => matching('id', hideDeleted, { count: 'exact' }).limit(1))
  if (countError || count === null) return NextResponse.json({ error: 'Seller listings unavailable' }, { status: 500 })
  const page = clampPage(requestedPage, count, limit)
  const { data, error } = count === 0 ? { data: [], error: null } : await notDeleted(hideDeleted => matching(PUBLIC_LISTING_COLUMNS, hideDeleted)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range((page - 1) * limit, page * limit - 1))
  if (error) return NextResponse.json({ error: 'Seller listings unavailable' }, { status: 500 })

  const pages = pageCount(count, limit)
  return NextResponse.json({
    listings: ((data ?? []) as unknown as Record<string, unknown>[]).map(publicListing),
    page,
    limit,
    total: count,
    page_count: pages,
    has_more: page < pages,
    next_page: page < pages ? page + 1 : null,
  }, { headers: { 'Cache-Control': 'no-store' } })
})

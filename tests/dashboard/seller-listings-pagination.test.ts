import './transactions-register.mjs'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextRequest } from 'next/server'
import { alice, bob, origin, reset, sessionHeaders, state } from '../marketplace/fixtures'
import { GET as listingsRoute } from '../../src/app/api/seller/listings/route'
import { GET as callsRoute } from '../../src/app/api/seller/calls/route'
import { GET as earningsRoute } from '../../src/app/api/seller/earnings-by-api/route'
import { ListingPagination } from '../../src/app/dashboard/apis/listing-controls'
import { clampPage, DEFAULT_SELLER_LISTING_QUERY, fetchSellerListings, fetchSellerListingStatistics, pageCount, pageRange, resizedPage, visiblePages, type SellerListingQuery } from '../../src/lib/seller-listings'

const wallet = alice.address.toLowerCase()
const idFor = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
type Row = { id: string; name: string; is_active: boolean }

function seed(count: number, owner = wallet, offset = 0) {
  for (let index = offset; index < offset + count; index += 1) {
    state.tables.api_listings.push({
      id: idFor(index), name: `Seller API ${index}`, seller_wallet: owner, is_active: index % 7 !== 0, encrypted_key: 'secret',
      // Bulk-created rows share timestamps; the id tie-break must keep pages stable.
      created_at: new Date(Date.UTC(2026, 9, 28) + Math.floor(index / 10) * 1000).toISOString(),
    })
  }
}

let headers: Record<string, string>
let paths: string[]
beforeEach(() => { reset(); headers = sessionHeaders(); paths = [] })

const request = async (path: string) => {
  paths.push(path)
  const input = new NextRequest(origin + path, { headers })
  const route = path.startsWith('/api/seller/listings') ? listingsRoute : path.startsWith('/api/seller/calls') ? callsRoute : earningsRoute
  return await (route as (request: NextRequest) => Promise<Response>)(input)
}
const load = (query: Partial<SellerListingQuery> = {}) =>
  fetchSellerListings<Row>(request, wallet, { ...DEFAULT_SELLER_LISTING_QUERY, ...query })

test('zero listings return one empty page', async () => {
  seed(3, bob.address.toLowerCase())
  const result = await load()
  assert.deepEqual([result.listings.length, result.total, result.page, result.page_count], [0, 0, 1, 1])
  assert.deepEqual(pageRange(1, 50, 0), { from: 0, to: 0 })
})

test('exactly one full page has no second page, and one more row creates it', async () => {
  seed(50)
  const full = await load()
  assert.deepEqual([full.listings.length, full.total, full.page_count], [50, 50, 1])
  seed(1, wallet, 50)
  assert.equal((await load()).page_count, 2)
  assert.equal((await load({ page: 2 })).listings.length, 1)
})

test('every one of 706 listings is reachable exactly once at every page size', async () => {
  seed(706)
  seed(20, bob.address.toLowerCase(), 1000)
  for (const [pageSize, pages, lastRows] of [[25, 29, 6], [50, 15, 6], [100, 8, 6], [200, 4, 106]]) {
    const seen: string[] = []
    for (let page = 1; page <= pages; page += 1) {
      const result = await load({ page, pageSize })
      assert.deepEqual([result.page, result.limit, result.total, result.page_count], [page, pageSize, 706, pages])
      assert.equal(result.listings.length, page === pages ? lastRows : pageSize)
      seen.push(...result.listings.map(listing => listing.id))
    }
    assert.equal(seen.length, 706)
    assert.deepEqual(new Set(seen), new Set(Array.from({ length: 706 }, (_, index) => idFor(index))))
  }
})

test('a page past the end, such as after deleting its last row, falls back to the last page', async () => {
  seed(51)
  state.tables.api_listings.pop()
  const result = await load({ page: 2 })
  assert.deepEqual([result.page, result.listings.length, result.total], [1, 50, 50])
})

test('search matches names case-insensitively, treats wildcards literally, and pages its own total', async () => {
  seed(706)
  state.tables.api_listings[5].name = 'Uptime 100% API'
  state.tables.api_listings[6].name = 'snake_case'
  const broad = await load({ search: ' SELLER api 1 ', pageSize: 25 })
  assert.equal(broad.total, 111)
  assert.equal((await load({ search: 'seller api 1', pageSize: 25, page: 5 })).listings.length, 11)
  assert.deepEqual((await load({ search: '100%' })).listings.map(row => row.name), ['Uptime 100% API'])
  assert.deepEqual((await load({ search: 'snake_' })).listings.map(row => row.name), ['snake_case'])
  assert.equal((await load({ search: 'nothing like this' })).total, 0)
})

test('status filter splits all listings into active and inactive and combines with search', async () => {
  seed(706)
  const active = await load({ status: 'active' })
  const inactive = await load({ status: 'inactive' })
  assert.deepEqual([active.total, inactive.total], [605, 101])
  assert.ok(active.listings.every(row => row.is_active) && inactive.listings.every(row => !row.is_active))
  assert.deepEqual((await load({ status: 'inactive', search: 'API 70' })).listings.map(row => row.name).sort(), ['Seller API 70', 'Seller API 700'])
})

test('the route is owner-only, hides credentials, and rejects invalid filters', async () => {
  seed(1)
  assert.equal((await request(`/api/seller/listings?seller_wallet=${bob.address.toLowerCase()}`)).status, 403)
  assert.equal((await request(`/api/seller/listings?seller_wallet=${wallet}&status=broken`)).status, 400)
  assert.equal((await request(`/api/seller/listings?seller_wallet=${wallet}&q=${'a'.repeat(101)}`)).status, 400)
  assert.equal((await (await request(`/api/seller/listings?seller_wallet=${wallet}&limit=5000`)).json()).limit, 200)
  assert.equal(JSON.stringify(await load()).includes('secret'), false)
  headers = { origin }
  assert.equal((await request(`/api/seller/listings?seller_wallet=${wallet}`)).status, 401)
})

test('statistics load for the last page and for 200 rows within the 100-ID route limit', async () => {
  seed(706)
  // Index 0 is the oldest listing, so it is on the last page.
  state.tables.purchases.push({ id: idFor(5000), api_id: idFor(0), amount_usdc: 0.0011, seller_share_usdc: 0.0009 })
  state.tables.api_calls.push({ id: idFor(6000), api_id: idFor(0), created_at: '2026-11-01T00:00:00.000Z', latency_ms: 10, success: true })
  const last = await load({ page: 4, pageSize: 200 })
  const statistics = await fetchSellerListingStatistics(request, wallet, last.listings.map(row => row.id))
  assert.equal(statistics.size, 106)
  assert.deepEqual(statistics.get(idFor(0)), { calls: 1, total: 0.0011, successRate: 100 })
  assert.deepEqual(statistics.get(idFor(1)), { calls: null, total: 0, successRate: null })

  paths = []
  const first = await load({ pageSize: 200 })
  assert.equal((await fetchSellerListingStatistics(request, wallet, first.listings.map(row => row.id))).size, 200)
  assert.equal(paths.filter(path => path.includes('api_ids')).length, 4)
})

test('page arithmetic covers boundaries and page size changes', () => {
  assert.deepEqual([pageCount(0, 50), pageCount(50, 50), pageCount(51, 50), pageCount(706, 50)], [1, 1, 2, 15])
  assert.deepEqual([clampPage(0, 706, 50), clampPage(15, 706, 50), clampPage(16, 706, 50)], [1, 15, 15])
  assert.deepEqual(pageRange(15, 50, 706), { from: 701, to: 706 })
  assert.deepEqual(visiblePages(1, 15), [1, 2, 3, 4, 5])
  assert.deepEqual(visiblePages(8, 15), [6, 7, 8, 9, 10])
  assert.deepEqual(visiblePages(15, 15), [11, 12, 13, 14, 15])
  assert.deepEqual(visiblePages(2, 3), [1, 2, 3])
  // Row 301 stays visible: page 7 of 50 -> page 4 of 100 -> page 2 of 200 -> page 13 of 25.
  assert.deepEqual([resizedPage(7, 50, 100), resizedPage(7, 50, 200), resizedPage(7, 50, 25)], [4, 2, 13])
})

test('controls show the range and disable navigation at both ends', () => {
  const render = (page: number, total = 706) => renderToStaticMarkup(createElement(ListingPagination, {
    page, total, pageSize: 50, selectedPageSize: 50, loading: false, onPage: () => {}, onPageSize: () => {},
  }))
  const disabled = (html: string) => [...html.matchAll(/<button[^>]*disabled=""[^>]*>([^<]+)</g)].map(match => match[1])
  assert.match(render(1), /Showing 1 to 50 of 706/)
  assert.deepEqual(disabled(render(1)), ['First', 'Previous'])
  assert.deepEqual(disabled(render(8)), [])
  assert.match(render(8), /aria-current="page"[^>]*>8</)
  assert.match(render(15), /Showing 701 to 706 of 706/)
  assert.deepEqual(disabled(render(15)), ['Next', 'Last'])
  assert.deepEqual(disabled(render(1, 50)), ['First', 'Previous', 'Next', 'Last'])
  for (const size of [25, 50, 100, 200]) assert.match(render(1), new RegExp(`<option value="${size}"`))
})

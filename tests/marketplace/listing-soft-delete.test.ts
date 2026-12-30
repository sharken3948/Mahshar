import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { after, beforeEach, test } from 'node:test'
import { NextRequest } from 'next/server'
import { alice, bob, createServiceClient, origin, reset, sessionHeaders, state } from './fixtures'
import * as collection from '../../src/app/api/apis/route'
import * as item from '../../src/app/api/apis/[id]/route'
import { POST as verify } from '../../src/app/api/apis/[id]/verify/route'
import { GET as lastResponse } from '../../src/app/api/calls/last-response/route'
import { GET as buyerPurchases } from '../../src/app/api/purchases/route'
import { GET as sellerListings } from '../../src/app/api/seller/listings/route'
import { GET as sellerStatistics } from '../../src/app/api/seller/statistics/[wallet]/route'
import { GET as earningsByApi } from '../../src/app/api/seller/earnings-by-api/route'
import { GET as discover } from '../../src/app/api/agent/discover/route'
import { GET as proxy } from '../../src/app/api/proxy/[api_id]/route'
import { credentialProxyAllowed } from '../../src/lib/marketplace/listing-security'
import { toPublicSeoListing } from '../../src/lib/seo/listing'
import { createDiscoveryClient } from '../../src/lib/mcp/discovery-client'
import { issuePurchaseAccess, PURCHASE_ACCESS_HEADER } from '../../src/lib/marketplace/purchase-access'

const seller = alice.address.toLowerCase()
const buyer = bob.address.toLowerCase()
const sold = '00000000-0000-4000-8000-000000000001'
const kept = '00000000-0000-4000-8000-000000000002'
const context = (id: string) => ({ params: Promise.resolve({ id }) })
const originalError = console.error
let logs: string[]
let previousFlag: string | undefined

function request(path: string, method = 'GET', body?: unknown) {
  return new NextRequest(origin + path, { method, headers: { ...sessionHeaders(), 'content-type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }) })
}
const remove = (id: string) => item.DELETE(request(`/api/apis/${id}`, 'DELETE', { seller_wallet: seller }), context(id))
const patch = (id: string, body: object) => item.PATCH(request(`/api/apis/${id}`, 'PATCH', { seller_wallet: seller, ...body }), context(id))
const row = (id: string) => state.tables.api_listings.find(candidate => candidate.id === id)
const listingPage = async (query = '') =>
  await (await sellerListings(request(`/api/seller/listings?seller_wallet=${seller}${query}`))).json()
const statistics = async () =>
  await (await sellerStatistics(request(`/api/seller/statistics/${seller}?listing_page=1`), { params: Promise.resolve({ wallet: seller }) })).json()

function addListing(id: string, name: string) {
  state.tables.api_listings.push({ id, name, description: 'Returns weather data for a city.', category: 'Data', seller_wallet: seller,
    endpoint_url: `https://seller.example/${id}`, auth_type: 'public', auth_param_name: null, encrypted_key: null, method: 'GET',
    payment_model: 'pay-per-call', price_per_call: 1, example_request: '', example_response: '{"ok":true}', body_required: false,
    request_schema: null, response_schema: null, dynamic_path_supported: false, path_parameters: null, query_parameters: null,
    expected_status_codes: null, score: 9, source: 'manual', free_worker_candidate_id: null,
    is_active: true, verified_at: '2026-10-01T00:00:00.000Z', created_at: `2026-10-0${id.slice(-1)}T00:00:00.000Z` })
}
function addSale(id = sold) {
  state.tables.purchases.push({ id: 'purchase-1', api_id: id, buyer_wallet: buyer, amount_usdc: 5, seller_share_usdc: 4.5, tx_hash: '0x1', created_at: '2026-10-05T00:00:00.000Z' })
  state.tables.x402_settlement_attempts.push({ id: 'attempt-1', api_id: id, purchase_id: 'purchase-1', state: 'ACCOUNTING_COMPLETE' })
  state.tables.api_calls.push({ id: 'call-1', api_id: id, purchase_id: 'purchase-1', buyer_wallet: buyer, success: true, latency_ms: 10,
    created_at: '2026-10-05T00:00:00.000Z', response_body: { weather: 'sunny' }, response_expires_at: '2999-01-01T00:00:00.000Z' })
}

beforeEach(() => {
  reset(); logs = []
  console.error = (...parts: unknown[]) => { logs.push(parts.join(' ')) }
  previousFlag = process.env.DASHBOARD_READ_AGGREGATES_ENABLED
  delete process.env.DASHBOARD_READ_AGGREGATES_ENABLED
  addListing(sold, 'Weather Sold'); addListing(kept, 'Weather Kept')
})
after(() => { console.error = originalError; if (previousFlag !== undefined) process.env.DASHBOARD_READ_AGGREGATES_ENABLED = previousFlag })

test('a listing without history is permanently deleted', async () => {
  const response = await remove(kept)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { success: true, deletion: 'permanent', message: 'Listing deleted.' })
  assert.equal(row(kept), undefined)
})

test('any one of calls, purchases or settlements makes the delete a soft delete', async () => {
  for (const table of ['api_calls', 'purchases', 'x402_settlement_attempts']) {
    reset(); addListing(sold, 'Weather Sold')
    state.tables[table].push({ id: 'reference', api_id: sold })
    const response = await remove(sold)
    const body = await response.json()
    assert.deepEqual([response.status, body.success, body.deletion], [200, true, 'hidden'], table)
    assert.match(body.message, /past sales, earnings and buyer receipts are kept/)
    assert.equal(row(sold)!.is_active, false)
    assert.ok(Date.parse(row(sold)!.deleted_at) > 0)
    assert.equal(state.tables[table].length, 1)
  }
})

test('a foreign key refusal from any other reference falls back to a soft delete', async () => {
  state.listingDeleteError = { code: '23503', message: 'still referenced from table "crawl_queue"' }
  assert.equal((await (await remove(kept)).json()).deletion, 'hidden')
  assert.equal(row(kept)!.is_active, false)
})

test('other database errors are logged and reported without leaking details or changing the listing', async () => {
  state.listingDeleteError = { code: '57014', message: 'sensitive statement timeout detail' }
  const before = structuredClone(row(kept))
  const response = await remove(kept)
  const body = await response.json()
  assert.equal(response.status, 500)
  assert.match(body.error, /could not delete this listing\. Nothing was changed/)
  assert.equal(JSON.stringify(body).includes('sensitive'), false)
  assert.ok(logs.some(line => line.includes(kept) && line.includes('57014') && line.includes('sensitive statement timeout detail')))
  assert.deepEqual(row(kept), before)

  addSale(); state.listingUpdateError = { code: 'P0001', message: 'guard refused' }
  const refused = await remove(sold)
  assert.equal(refused.status, 500)
  assert.match((await refused.json()).error, /refused to hide it\. Nothing was changed/)
  assert.ok(logs.some(line => line.includes('soft delete') && line.includes('P0001')))
})

test('an unreadable history check never deletes', async () => {
  state.failApiCallRead = true
  assert.equal((await remove(kept)).status, 503)
  assert.ok(row(kept))
})

test('a deleted listing is hidden everywhere public and from every seller list', async () => {
  addSale(); await remove(sold)
  assert.deepEqual((await (await discover(new NextRequest(`${origin}/api/agent/discover`))).json()).apis.map((api: any) => api.id), [kept])
  // The sitemap, marketplace and listing pages all read through these two active-only queries and this gate.
  assert.equal(toPublicSeoListing(row(sold)!), null)
  assert.equal(toPublicSeoListing(row(kept)!)?.id, kept)
  const catalog = readFileSync('src/lib/seo/public-catalog.ts', 'utf8')
  assert.equal(catalog.split(".from('api_listings')").length - 1, 2)
  assert.equal(catalog.split(".eq('is_active', true)").length - 1, 2)
  assert.deepEqual((await (await collection.GET(new NextRequest(`${origin}/api/apis`))).json()).apis.map((api: any) => api.id), [kept])
  const mcp = createDiscoveryClient({ origin, fetcher: async target => await discover(new NextRequest(String(target))) })
  assert.equal(await mcp.find(sold), null)
  assert.equal((await mcp.find(kept))?.id, kept)
  assert.equal((await proxy(new NextRequest(`${origin}/api/proxy/${sold}`), { params: Promise.resolve({ api_id: sold }) })).status, 403)

  assert.deepEqual((await (await collection.GET(request(`/api/apis?seller_wallet=${seller}`))).json()).apis.map((api: any) => api.id), [kept])
  for (const query of ['', '&q=weather', '&status=active']) {
    const page = await listingPage(query)
    assert.deepEqual([page.total, page.listings.map((api: any) => api.id)], [1, [kept]], query)
  }
  assert.equal((await listingPage('&status=inactive')).total, 0)
  assert.equal((await listingPage('&q=sold')).total, 0)
  assert.equal((await item.GET(request(`/api/apis/${sold}`), context(sold))).status, 404)
})

test('pagination totals exclude deleted listings', async () => {
  reset()
  for (let index = 0; index < 60; index += 1) addListing(`00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`, `API ${index}`)
  assert.deepEqual([(await listingPage('&limit=50')).total, (await listingPage('&limit=50')).page_count], [60, 2])
  for (const listing of state.tables.api_listings.slice(0, 10)) Object.assign(listing, { deleted_at: '2026-12-25T00:00:00.000Z', is_active: false })
  const page = await listingPage('&limit=50&page=2')
  assert.deepEqual([page.total, page.page_count, page.page, page.listings.length], [50, 1, 1, 50])
})

test('a deleted listing still counts in earnings, balance and statistics', async () => {
  addSale()
  const before = await statistics()
  await remove(sold)
  const afterDelete = await statistics()
  for (const key of ['total_earnings', 'accumulated_share', 'withdrawable_balance', 'total_calls', 'earnings_by_api']) {
    assert.deepEqual(afterDelete[key], before[key], key)
  }
  assert.deepEqual([afterDelete.total_earnings, afterDelete.withdrawable_balance], [5, 4.5])
  assert.deepEqual([before.listing_count, afterDelete.listing_count, afterDelete.active_listing_count], [2, 1, 1])
  assert.deepEqual(afterDelete.listings.map((api: any) => api.id), [kept])
  const breakdown = await (await earningsByApi(request(`/api/seller/earnings-by-api?seller_wallet=${seller}`))).json()
  assert.deepEqual(breakdown.earnings_by_api, [{ api_id: sold, api_name: 'Weather Sold', total: 5, calls: 1 }])
  const reserved = await createServiceClient().rpc('mahshar_reserve_seller_withdrawal', { p_seller_wallet: seller, p_amount_usdc: 4.5, p_network_id: 'eip155:5042' })
  assert.equal(reserved.error, null)
})

test('the aggregate path keeps SQL totals and subtracts only the listing count', async () => {
  addSale(); await remove(sold)
  process.env.DASHBOARD_READ_AGGREGATES_ENABLED = 'true'
  state.dashboardStatistics = { total_earnings: 5, accumulated_share: 4.5, in_flight_withdrawals: 0, withdrawable_balance: 4.5,
    total_calls: 1, listing_count: 2, active_listing_count: 1, earnings_by_api: [] }
  const result = await statistics()
  assert.deepEqual([result.total_earnings, result.withdrawable_balance, result.total_calls, result.listing_count, result.active_listing_count], [5, 4.5, 1, 1, 1])
  assert.deepEqual(result.listings.map((api: any) => api.id), [kept])
})

test('buyers keep purchase history and saved responses', async () => {
  addSale(); await remove(sold)
  const bobRequest = (path: string) => new NextRequest(origin + path, { headers: sessionHeaders(bob) })
  const history = await (await buyerPurchases(bobRequest(`/api/purchases?buyer_wallet=${buyer}`))).json()
  assert.equal(JSON.stringify(history).includes('purchase-1'), true)
  const token = issuePurchaseAccess({ purchaseId: 'purchase-1', apiId: sold, buyerWallet: buyer })
  const saved = await lastResponse(new NextRequest(`${origin}/api/calls/last-response?api_id=${sold}&buyer_wallet=${buyer}`, { headers: { [PURCHASE_ACCESS_HEADER]: token } }))
  assert.deepEqual((await saved.json()).response_body, { weather: 'sunny' })
})

test('a deleted listing cannot be activated, edited, verified or deleted again', async () => {
  addSale(); await remove(sold)
  const before = structuredClone(row(sold))
  assert.equal((await patch(sold, { is_active: true })).status, 404)
  assert.equal((await patch(sold, { name: 'Back' })).status, 404)
  assert.equal((await verify(request(`/api/apis/${sold}/verify`, 'POST'), context(sold))).status, 404)
  assert.equal((await remove(sold)).status, 404)
  assert.deepEqual(row(sold), before)
})

test('an activation already in progress cannot revive a listing deleted in between', async () => {
  const listing = row(sold)!
  let reads = 0
  // The owner check reads null; the listing is deleted before the update runs.
  Object.defineProperty(listing, 'deleted_at', { enumerable: true, configurable: true, get: () => reads++ === 0 ? null : '2026-12-25T00:00:00.000Z' })
  listing.is_active = false
  assert.equal((await patch(sold, { is_active: true })).status, 409)
  assert.equal(listing.is_active, false)
})

test('before the migration reads and normal edits still work and history fails closed', async () => {
  state.deletedAtColumn = false
  addSale()
  assert.equal((await listingPage()).total, 2)
  assert.equal((await (await collection.GET(request(`/api/apis?seller_wallet=${seller}`))).json()).apis.length, 2)
  const result = await statistics()
  assert.deepEqual([result.listing_count, result.listings.length, result.total_earnings], [2, 2, 5])
  assert.equal((await patch(sold, { is_active: false })).status, 200)
  assert.equal((await patch(sold, { is_active: true })).status, 200)

  const before = structuredClone(row(sold))
  const refused = await remove(sold)
  assert.equal(refused.status, 409)
  assert.match((await refused.json()).error, /cannot be deleted yet\. Nothing was changed\. You can deactivate it instead/)
  assert.deepEqual(row(sold), before)
  assert.ok(logs.some(line => line.includes('deleted_at is missing')))
  assert.equal((await (await remove(kept)).json()).deletion, 'permanent')
})

test('every active-only public read keeps its filter and only the guarded route can activate', () => {
  for (const file of ['src/app/api/agent/discover/route.ts', 'src/app/api/ai/match/route.ts', 'src/app/api/apis/latency/route.ts', 'src/app/api/apis/route.ts']) {
    assert.match(readFileSync(file, 'utf8'), /\.eq\('is_active', true\)/, file)
  }
  const sources = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/.test(file) && !file.includes('.test.'))
  // Database writes that could set is_active to true: only the owner-checked PATCH builds one.
  const writers = sources.filter(file => /\.update\(\{[^}]*is_active: true|patch\.is_active = body/.test(readFileSync(`src/${file}`, 'utf8')))
  assert.deepEqual(writers, ['app/api/apis/[id]/route.ts'])
})

test('the migration only adds the column and nothing filters deleted listings out of money queries', () => {
  const sql = readFileSync('supabase/migrations/20261225120000_api_listings_soft_delete.sql', 'utf8')
  assert.equal(sql.trim(), 'alter table public.api_listings add column if not exists deleted_at timestamptz;')
  assert.equal(readdirSync('supabase/migrations').sort().at(-1), '20261225120000_api_listings_soft_delete.sql')
  for (const file of ['src/app/api/seller/earnings/route.ts', 'src/app/api/seller/earnings-by-api/route.ts', 'src/app/api/seller/calls/route.ts',
    'src/lib/dashboard-transactions.ts', 'src/lib/admin/purchases-data.ts', 'src/app/api/purchases/route.ts', 'src/app/api/calls/route.ts']) {
    assert.equal(readFileSync(file, 'utf8').includes('deleted_at'), false, file)
  }
})

test('an already active public listing without verification still reaches the payment step', async () => {
  addListing(sold, 'Weather'); row(sold)!.verified_at = null
  const response = await proxy(new NextRequest(`${origin}/api/proxy/${sold}`), { params: Promise.resolve({ api_id: sold }) })
  assert.notEqual(response.status, 409)
  assert.equal(credentialProxyAllowed({ encrypted_key: null, verified_at: null }), true)
})

test('an oversized listing stays editable and refuses only changes that make it bigger', async () => {
  const seed = (extra: object) => { reset(); addListing(sold, 'Weather'); Object.assign(row(sold)!, extra) }
  for (const extra of [{ example_response: 'x'.repeat(200_000) }, { description: 'd'.repeat(12_000) }]) {
    seed(extra)
    for (const change of [{ price_per_call: 2 }, { name: 'A longer new name' }, { is_active: false }, { is_active: true }]) {
      assert.equal((await patch(sold, change)).status, 200, JSON.stringify(change))
    }
    assert.equal((await remove(sold)).status, 200)
  }

  seed({ example_response: 'x'.repeat(20_000) })
  assert.equal((await patch(sold, { example_response: 'x'.repeat(20_001) })).status, 400)
  assert.equal((await patch(sold, { example_response: 'y'.repeat(20_000) })).status, 200)
  assert.equal((await patch(sold, { example_response: 'x'.repeat(18_000) })).status, 200)
  assert.equal((await patch(sold, { example_response: 'x'.repeat(16_000) })).status, 200)
  const refused = await patch(sold, { example_response: 'x'.repeat(16_001) })
  assert.equal(refused.status, 400)
  assert.deepEqual(await refused.json(), { error: 'Example response is too long. The limit is 16,000 characters.', field: 'example_response' })
  assert.equal(row(sold)!.example_response.length, 16_000)

  // Within every field limit, but over the total.
  const total = await patch(sold, { description: 'd'.repeat(9_440) })
  assert.equal(total.status, 413)
  assert.match((await total.json()).error, /^This listing is too large\. The total limit is 40,000 bytes\./)
  const body = await patch(sold, { example_response: 'x'.repeat(64 * 1024) })
  assert.equal(body.status, 413)
  assert.deepEqual(await body.json(), { error: 'This update is too large. The limit is 64 KB.' })
})

test('the longest live descriptions remain editable', async () => {
  for (const length of [9_440, 3_763]) {
    reset(); addListing(sold, 'D&D 5e API')
    Object.assign(row(sold)!, { description: 'd'.repeat(length), example_request: '{}', example_response: null })
    assert.equal((await patch(sold, { price_per_call: 2, name: 'Renamed', description: 'e'.repeat(length) })).status, 200)
    assert.equal((await patch(sold, { is_active: false })).status, 200)
    assert.equal((await patch(sold, { is_active: true })).status, 200)
  }
})

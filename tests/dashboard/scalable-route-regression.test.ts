import './transactions-register.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NextRequest } from 'next/server'
import { alice, bob, origin, reset, sessionHeaders, state } from '../marketplace/fixtures'
import * as sellerCalls from '../../src/app/api/seller/calls/route'
import * as sellerEarnings from '../../src/app/api/seller/earnings/route'
import * as sellerEarningsByApi from '../../src/app/api/seller/earnings-by-api/route'
import * as sellerStatistics from '../../src/app/api/seller/statistics/[wallet]/route'

const wallet = alice.address.toLowerCase()
const idFor = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`

function listing(index: number, nested = false) {
  const id = idFor(index)
  return {
    id,
    name: `Seller API ${index}`,
    description: 'fixture',
    category: 'Data',
    price_per_call: 0.1,
    payment_model: 'pay-per-call',
    seller_wallet: wallet,
    auth_type: 'public',
    encrypted_key: null,
    auth_param_name: null,
    endpoint_url: 'https://seller.example',
    method: 'GET',
    example_request: null,
    example_response: null,
    request_schema: null,
    response_schema: null,
    body_required: null,
    dynamic_path_supported: false,
    path_parameters: [],
    query_parameters: [],
    expected_status_codes: null,
    score: 9,
    uptime: 100,
    created_at: '2026-01-01T00:00:00.000Z',
    is_active: true,
    verified_at: '2026-01-01T00:00:00.000Z',
    ...(nested ? { api_listings: { name: `Seller API ${index}`, seller_wallet: wallet } } : {}),
  }
}

function request(path: string, headers = sessionHeaders()) {
  return new NextRequest(origin + path, { headers })
}

async function statisticsRequest(path = `/api/seller/statistics/${wallet}`) {
  return sellerStatistics.GET(request(path), { params: Promise.resolve({ wallet }) })
}

test('legacy seller reads remain correct and chunk listing-id filters', async () => {
  reset()
  for (let index = 0; index < 205; index += 1) state.tables.api_listings.push(listing(index))
  state.tables.purchases.push({ id: idFor(1000), api_id: idFor(4), amount_usdc: 1.25, seller_share_usdc: 1.1 })
  state.tables.api_calls.push({ id: idFor(2000), api_id: idFor(4), created_at: '2026-01-02T00:00:00.000Z', latency_ms: 10, success: true })

  const statistics = await statisticsRequest()
  assert.equal(statistics.status, 200)
  assert.equal((await statistics.json()).total_calls, 1)
  assert.deepEqual(state.queryInSizes, [100, 100, 5])

  state.queryInSizes = []
  const calls = await sellerCalls.GET(request(`/api/seller/calls?seller_wallet=${wallet}`))
  assert.equal(calls.status, 200)
  assert.equal((await calls.json()).groups.length, 1)
  assert.deepEqual(state.queryInSizes, [100, 100, 5])
})

test('legacy seller statistics bound the per-API response while retaining exact totals', async () => {
  reset()
  for (let index = 0; index < 205; index += 1) {
    state.tables.api_listings.push(listing(index))
    state.tables.purchases.push({ id: idFor(3000 + index), api_id: idFor(index), amount_usdc: 1.25, seller_share_usdc: 1.1 })
  }

  const statistics = await statisticsRequest()
  assert.equal(statistics.status, 200)
  const body = await statistics.json()
  assert.equal(body.total_earnings, 256.25)
  assert.equal(body.total_calls, 205)
  assert.equal(body.earnings_by_api.length, 100)
  assert.deepEqual(body.earnings_by_api_page, { page: 1, limit: 100, has_more: true, next_page: 2 })
  assert.equal(body.earnings_by_api_total_count, 205)

  state.queryInSizes = []
  const secondPage = await sellerEarningsByApi.GET(request(`/api/seller/earnings-by-api?seller_wallet=${wallet}&page=2`))
  assert.equal(secondPage.status, 200)
  const secondBody = await secondPage.json()
  assert.equal(secondBody.earnings_by_api.length, 100)
  assert.equal(secondBody.earnings_by_api_page.page, 2)
  assert.equal(secondBody.earnings_by_api_page.has_more, true)
  assert.deepEqual(state.queryInSizes, [100, 100, 5])
})

test('aggregate-enabled seller statistics, activity, and earnings use the approved RPC contract', async () => {
  reset()
  state.tables.api_listings.push(listing(1))
  state.tables.purchases.push({
    id: idFor(1001), api_id: idFor(1), amount_usdc: 1.25, seller_share_usdc: 1.1,
    buyer_wallet: '0x' + '22'.repeat(20), created_at: '2026-01-02T00:00:00.000Z',
    api_listings: { name: 'Seller API 1', seller_wallet: wallet },
  })
  state.dashboardStatistics = {
    total_earnings: '1.25', accumulated_share: '1.1', in_flight_withdrawals: '0', withdrawable_balance: '1.1',
    total_calls: 1, listing_count: 1, active_listing_count: 1,
    earnings_by_api: [{ api_id: idFor(1), api_name: 'Seller API 1', total: 1.25, calls: 1 }],
  }
  state.dashboardCallGroups = {
    groups: [{ api_id: idFor(1), api_name: 'Seller API 1', count: 1, avgLatency: 10, successRate: 100, lastCalled: '2026-01-02T00:00:00.000Z', calls: [] }],
    has_more: false,
    next_cursor: null,
  }
  state.dashboardEarningsByApi = {
    earnings_by_api: [{ api_id: idFor(2), api_name: 'Seller API 2', total: 2.5, calls: 2 }],
    earnings_by_api_page: { page: 2, limit: 100, has_more: false, next_page: null },
    earnings_by_api_total_count: 2,
  }
  const previous = process.env.DASHBOARD_READ_AGGREGATES_ENABLED
  process.env.DASHBOARD_READ_AGGREGATES_ENABLED = 'true'
  try {
    const statistics = await statisticsRequest()
    assert.equal(statistics.status, 200)
    assert.equal((await statistics.json()).listing_count, 1)

    const calls = await sellerCalls.GET(request(`/api/seller/calls?seller_wallet=${wallet}&recent=1&limit=100`))
    assert.equal(calls.status, 200)
    assert.equal((await calls.json()).has_more, false)

    const earnings = await sellerEarnings.GET(request(`/api/seller/earnings?seller_wallet=${wallet}`))
    assert.equal(earnings.status, 200)
    assert.equal((await earnings.json()).withdrawable_balance, 1.1)
    const earningsPage = await sellerEarningsByApi.GET(request(`/api/seller/earnings-by-api?seller_wallet=${wallet}&page=2`))
    assert.equal(earningsPage.status, 200)
    assert.deepEqual((await earningsPage.json()).earnings_by_api, [{ api_id: idFor(2), api_name: 'Seller API 2', total: 2.5, calls: 2 }])
    const crossWalletPage = await sellerEarningsByApi.GET(request(`/api/seller/earnings-by-api?seller_wallet=${bob.address.toLowerCase()}&page=2`))
    assert.equal(crossWalletPage.status, 403)
    assert.deepEqual(state.dashboardRpcCalls, [
      'dashboard_seller_statistics_for_apis', 'dashboard_seller_call_groups', 'dashboard_seller_statistics',
      'dashboard_seller_earnings_by_api',
    ])
    assert.deepEqual(state.queryInSizes, [])
  } finally {
    if (previous === undefined) delete process.env.DASHBOARD_READ_AGGREGATES_ENABLED
    else process.env.DASHBOARD_READ_AGGREGATES_ENABLED = previous
  }
})

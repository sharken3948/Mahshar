import './targeted-statistics-register.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NextRequest } from 'next/server'
import { SELLER, UUID, observations, scenario, setScenario } from './targeted-statistics-register.mjs'
import { GET as statistics } from '../../src/app/api/seller/statistics/[wallet]/route'
import { GET as calls } from '../../src/app/api/seller/calls/route'
import { GET as earnings } from '../../src/app/api/seller/earnings-by-api/route'

process.env.DASHBOARD_READ_AGGREGATES_ENABLED = 'true'
const origin = 'https://mahshar.xyz'
const request = (path: string) => new NextRequest(origin + path)
const body = async (response: Response) => ({ response, json: await response.json() as any })
const query = () => observations.filter(item => item.kind === 'query')
// The aggregate counts every row, so one extra single-row read counts deleted listings.
const deletedCounts = () => observations.filter(item => item.kind === 'deleted-count')
const rpcs = () => observations.filter(item => item.kind === 'rpc')

test('statistics reads stay bounded for 0, 100, 109, 1,000, and 5,000 APIs', async () => {
  const measurements: unknown[] = []
  for (const count of [0, 100, 109, 1_000, 5_000]) {
    setScenario(count)
    const result = await body(await statistics(request(`/api/seller/statistics/${SELLER}`), { params: Promise.resolve({ wallet: SELLER }) }))
    assert.equal(result.response.status, 200)
    assert.equal(result.json.listing_count, count)
    assert.equal(result.json.listings.length, Math.min(count, 100))
    assert.equal(query().length, 1)
    assert.deepEqual(deletedCounts().map(item => item.take), [1])
    assert.equal(observations.length, 3)
    assert.deepEqual(query()[0].range, count === 0 ? [0, 100] : [0, 100])
    assert.ok((query()[0].responseBytes ?? 0) < 100_000)
    assert.equal(rpcs().length, 1)
    assert.ok(rpcs()[0].apiCount <= 100)
    assert.ok(rpcs()[0].responseBytes < 100_000)
    const routeResponseBytes = Buffer.byteLength(JSON.stringify(result.json))
    assert.ok(routeResponseBytes < 150_000)
    measurements.push({
      seller_apis: count,
      database_requests: observations.length,
      listing_query_rows: query()[0].range ? Math.min(count, 101) : 0,
      listing_query_response_bytes: query()[0].responseBytes,
      statistics_rpc_response_bytes: rpcs()[0].responseBytes,
      route_response_bytes: routeResponseBytes,
      selected_api_ids: rpcs()[0].apiCount,
    })
  }
  console.log('TARGETED_ROUTE_MEASUREMENTS ' + JSON.stringify(measurements))
})

test('statistics, earnings, and seller activity accept only the selected API IDs', async () => {
  setScenario(5_000)
  const ids = [UUID(1), UUID(2), UUID(3)]
  const params = ids.map(id => `api_ids=${id}`).join('&')

  const stats = await body(await statistics(request(`/api/seller/statistics/${SELLER}?${params}`), { params: Promise.resolve({ wallet: SELLER }) }))
  assert.equal(stats.response.status, 200)
  assert.deepEqual(stats.json.earnings_by_api.map((row: { api_id: string }) => row.api_id), ids)
  assert.equal(query().length, 1)
  assert.equal(query()[0].inCount, 3)
  assert.equal(deletedCounts().length, 1)
  assert.equal(rpcs().length, 1)
  assert.equal(rpcs()[0].apiCount, 3)
  const statsRouteResponseBytes = Buffer.byteLength(JSON.stringify(stats.json))

  observations.length = 0
  const activity = await body(await calls(request(`/api/seller/calls?seller_wallet=${SELLER}&recent=1&${params}`)))
  assert.equal(activity.response.status, 200)
  assert.equal(activity.json.groups.length, 3)
  assert.equal(rpcs().length, 1)
  assert.equal(rpcs()[0].name, 'dashboard_seller_call_groups_for_apis')
  assert.equal(rpcs()[0].apiCount, 3)
  assert.equal(query().length, 0)
  const activityDatabaseRequests = observations.length
  const activityRouteResponseBytes = Buffer.byteLength(JSON.stringify(activity.json))

  observations.length = 0
  const apiEarnings = await body(await earnings(request(`/api/seller/earnings-by-api?seller_wallet=${SELLER}&${params}`)))
  assert.equal(apiEarnings.response.status, 200)
  assert.equal(apiEarnings.json.earnings_by_api.length, 3)
  assert.equal(rpcs().length, 1)
  assert.equal(rpcs()[0].name, 'dashboard_seller_earnings_for_apis')
  assert.equal(rpcs()[0].apiCount, 3)
  assert.equal(query().length, 0)
  console.log('TARGETED_SELECTION_MEASUREMENTS ' + JSON.stringify({
    stats_database_requests: 3,
    stats_route_response_bytes: statsRouteResponseBytes,
    activity_database_requests: activityDatabaseRequests,
    activity_route_response_bytes: activityRouteResponseBytes,
    earnings_database_requests: observations.length,
    earnings_route_response_bytes: Buffer.byteLength(JSON.stringify(apiEarnings.json)),
  }))
})

test('malformed and oversized API selections are rejected before database reads', async () => {
  setScenario(5_000)
  const oversized = Array.from({ length: 101 }, (_, index) => `api_ids=${UUID(index + 1)}`).join('&')
  for (const path of [
    `/api/seller/statistics/${SELLER}?${oversized}`,
    `/api/seller/calls?seller_wallet=${SELLER}&recent=1&${oversized}`,
    `/api/seller/earnings-by-api?seller_wallet=${SELLER}&${oversized}`,
    `/api/seller/calls?seller_wallet=${SELLER}&recent=1&api_ids=not-a-uuid`,
  ]) {
    observations.length = 0
    const response = path.includes('/statistics/')
      ? await statistics(request(path), { params: Promise.resolve({ wallet: SELLER }) })
      : path.includes('/calls?') ? await calls(request(path)) : await earnings(request(path))
    assert.equal(response.status, 400)
    assert.equal(observations.length, 0)
  }
})

import Module from 'node:module'

const load = Module._load
export const SELLER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
export const UUID = index => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
export const observations = []
export const scenario = { listingCount: 0 }

export function setScenario(listingCount) {
  scenario.listingCount = listingCount
  observations.length = 0
}

function listing(index) {
  const id = UUID(index + 1)
  return {
    id,
    seller_wallet: SELLER,
    name: `API ${index + 1}`,
    description: 'bounded fixture',
    endpoint_url: '',
    auth_type: 'public',
    auth_param_name: null,
    example_request: null,
    example_response: null,
    category: 'Data',
    price_per_call: 1,
    payment_model: 'pay-per-call',
    method: 'GET',
    score: 9,
    uptime: 100,
    created_at: '2026-01-01T00:00:00.000Z',
    is_active: index % 2 === 0,
    verified_at: '2026-01-01T00:00:00.000Z',
  }
}

function selectedListings(ids) {
  const wanted = new Set(ids ?? [])
  return Array.from({ length: scenario.listingCount }, (_, index) => listing(index))
    .filter(row => wanted.size === 0 ? false : wanted.has(row.id))
}

class Query {
  columns = '*'
  ids = null
  start = null
  end = null

  constructor(table) { this.table = table }
  select(columns) { this.columns = columns; return this }
  ilike() { return this }
  in(_column, values) { this.ids = [...values]; return this }
  order() { return this }
  is() { return this }
  limit(value) { this.take = value; return this }
  // Only the deleted-listing count uses not(); this fixture has no deleted listings.
  not() { this.ids = []; this.deletedCount = true; return this }
  range(start, end) { this.start = start; this.end = end; return this }
  then(resolve, reject) {
    try {
      let rows = this.table === 'api_listings'
        ? this.ids ? selectedListings(this.ids) : Array.from({ length: scenario.listingCount }, (_, index) => listing(index))
        : []
      if (this.start !== null) rows = rows.slice(this.start, (this.end ?? rows.length) + 1)
      const result = { data: rows, error: null, count: rows.length }
      observations.push({
        kind: this.deletedCount ? 'deleted-count' : 'query',
        take: this.take ?? null,
        table: this.table,
        inCount: this.ids?.length ?? null,
        range: this.start === null ? null : [this.start, this.end],
        responseBytes: Buffer.byteLength(JSON.stringify(rows)),
      })
      return Promise.resolve(result).then(resolve, reject)
    } catch (error) {
      return Promise.reject(error).then(resolve, reject)
    }
  }
}

function selectedIds(args) {
  return Array.isArray(args.p_api_ids) ? args.p_api_ids : []
}

function rpcResult(name, args) {
  const ids = selectedIds(args)
  const rows = selectedListings(ids)
  if (name === 'dashboard_seller_statistics_for_apis') {
    return {
      total_earnings: scenario.listingCount * 2,
      accumulated_share: scenario.listingCount * 1.8,
      in_flight_withdrawals: 0,
      withdrawable_balance: scenario.listingCount * 1.8,
      total_calls: scenario.listingCount,
      listing_count: scenario.listingCount,
      active_listing_count: Math.ceil(scenario.listingCount / 2),
      earnings_by_api: rows.map(row => ({ api_id: row.id, api_name: row.name, total: 2, calls: 1 })),
    }
  }
  if (name === 'dashboard_seller_earnings_for_apis') {
    return {
      earnings_by_api: rows.map(row => ({ api_id: row.id, api_name: row.name, total: 2, calls: 1 })),
      earnings_by_api_page: { page: 1, limit: 100, has_more: false, next_page: null },
      earnings_by_api_total_count: rows.length,
    }
  }
  if (name === 'dashboard_seller_call_groups_for_apis') {
    return {
      groups: rows.map(row => ({ api_id: row.id, api_name: row.name, count: 1, avgLatency: 10, successRate: 100, lastCalled: '2026-01-01T00:00:00.000Z', calls: [] })),
    }
  }
  return { earnings_by_api: [], earnings_by_api_page: { page: 1, limit: 100, has_more: false, next_page: null }, earnings_by_api_total_count: 0 }
}

const database = {
  from(table) { return new Query(table) },
  rpc(name, args) {
    const result = rpcResult(name, args)
    observations.push({ kind: 'rpc', name, apiCount: selectedIds(args).length, responseBytes: Buffer.byteLength(JSON.stringify(result)) })
    return Promise.resolve({ data: result, error: null })
  },
}

Module._load = function(specifier, parent, isMain) {
  if (specifier === 'server-only') return {}
  if (specifier === '@/lib/supabase/server') return { createServiceClient: () => database }
  if (specifier === '@/lib/marketplace/server') return { withWalletSession: handler => async (request, context) => handler(request, SELLER, context) }
  if (specifier === '@/lib/marketplace/operation-authorization') return { assertWalletClaim: () => {} }
  if (specifier === '@/lib/marketplace/public-listing') return { PUBLIC_LISTING_COLUMNS: '*', publicListing: row => row }
  if (specifier === '@/lib/marketplace/seller-statistics') return {
    aggregateSellerStatistics: () => ({ total_earnings: 0, accumulated_share: 0, in_flight_withdrawals: 0, withdrawable_balance: 0, earnings_by_api: [], total_calls: 0 }),
    paidCallCount: () => 0,
    paginateSellerEarningsByApi: () => ({ earnings_by_api: [], earnings_by_api_page: { page: 1, limit: 100, has_more: false, next_page: null }, earnings_by_api_total_count: 0 }),
    SELLER_EARNINGS_BY_API_PAGE_SIZE: 100,
  }
  return load.call(this, specifier, parent, isMain)
}

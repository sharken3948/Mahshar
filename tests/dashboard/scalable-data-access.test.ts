import './transactions-register.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { getWalletTransactions } from '../../src/lib/dashboard-transactions'
import { decodeSellerCallCursor, encodeSellerCallCursor } from '../../src/lib/dashboard-read-access'

const SELLER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const UUID = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`

type QueryObservation = {
  table: string
  columns: string
  filters: string[]
  limit: number | null
  rowBytes: number
}

function trackedEarningsDatabase(rowCount = 51) {
  const observations: QueryObservation[] = []
  const rows = Array.from({ length: rowCount }, (_, index) => ({
    id: UUID(index + 1),
    api_id: UUID(10_000 + index),
    amount_usdc: '1.100000',
    seller_share_usdc: '0.900000',
    tx_hash: `payment-${index}`,
    settlement_attempt_id: null,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    api_listings: { name: `Seller API ${index}` },
  }))

  class Query {
    private columns = '*'
    private filters: string[] = []
    private maximum: number | null = null

    constructor(private readonly table: string) {}
    select(columns: string) { this.columns = columns; return this }
    eq(key: string, value: unknown) { this.filters.push(`eq:${key}=${String(value)}`); return this }
    not(key: string, operator: string, value: unknown) { this.filters.push(`not:${key}.${operator}.${String(value)}`); return this }
    order() { return this }
    limit(value: number) { this.maximum = value; return this }
    then(resolve: (value: { data: unknown[]; error: null }) => unknown) {
      const returned = this.table === 'purchases' && this.columns.includes('api_listings!inner(name)')
        ? rows.slice(0, this.maximum ?? rows.length)
        : []
      observations.push({ table: this.table, columns: this.columns, filters: [...this.filters], limit: this.maximum, rowBytes: Buffer.byteLength(JSON.stringify(returned)) })
      return Promise.resolve({ data: returned, error: null }).then(resolve)
    }
  }

  return {
    observations,
    db: { from: (table: string) => new Query(table) } as never,
  }
}

test('large seller transaction reads use one relational, bounded query instead of listing-ID fanout', async () => {
  for (const listingCount of [816, 1_000, 5_000]) {
    const { db, observations } = trackedEarningsDatabase()
    const result = await getWalletTransactions(SELLER, { filter: 'earnings', limit: 50, page: 1 }, db)
    assert.equal(result.records.length, 50)
    assert.deepEqual(observations.map(item => item.table), ['purchases'])
    assert.equal(observations[0].filters.some(filter => filter.startsWith('eq:api_listings.seller_wallet=')), true)
    assert.equal(observations[0].limit, 51)
    assert.equal(observations[0].columns.includes('api_listings!inner(name)'), true)

    const legacyQueryCount = 1 + Math.ceil(listingCount / 100)
    assert.ok(legacyQueryCount >= 10)
    assert.ok(observations.length < legacyQueryCount)
    assert.ok(observations[0].rowBytes < 20_000)
  }
})

test('seller activity cursor is bounded, deterministic, and rejects malformed cursors', () => {
  const cursor = { lastCalled: '2026-11-13T00:00:00.000Z', apiId: UUID(1) }
  assert.deepEqual(decodeSellerCallCursor(encodeSellerCallCursor(cursor)), cursor)
  assert.equal(decodeSellerCallCursor('not-a-cursor'), null)
  assert.equal(decodeSellerCallCursor(encodeSellerCallCursor({ lastCalled: 'not-a-date', apiId: UUID(1) })), null)
})

test('aggregate migration is service-role-only, invoker-scoped, and preserves seller filtering', () => {
  const sql = readFileSync('supabase/migrations/20261113000100_dashboard_scalable_reads.sql', 'utf8')
  assert.match(sql, /dashboard_seller_statistics\(p_seller_wallet text\)/)
  assert.match(sql, /dashboard_seller_call_groups\(/)
  assert.match(sql, /lower\(seller_wallet\)\s*=\s*lower\(p_seller_wallet\)/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.dashboard_seller_statistics\(text\) FROM PUBLIC/)
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.dashboard_seller_statistics\(text\) TO service_role/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.dashboard_seller_call_groups\(/)
  assert.doesNotMatch(sql, /SECURITY DEFINER/i)
})

test('transaction history source remains bounded and does not transfer seller listing IDs', () => {
  const source = readFileSync('src/lib/dashboard-transactions.ts', 'utf8')
  assert.match(source, /api_listings!inner\(name\)/)
  assert.match(source, /eq\('api_listings\.seller_wallet', wallet\)/)
  assert.doesNotMatch(source, /MAX_SELLER_LISTINGS|LISTING_QUERY_CHUNK|\.in\('api_id', ids\)/)
})

test('legacy seller activity chunks listing IDs while the aggregate path is unavailable', () => {
  const source = readFileSync('src/app/api/seller/calls/route.ts', 'utf8')
  assert.match(source, /CALL_QUERY_CHUNK = 100/)
  assert.match(source, /Math\.ceil\(listingApiIds\.length \/ CALL_QUERY_CHUNK\)/)
  assert.match(source, /Promise\.all\(chunks\.map\(ids => supabase/)
  assert.match(source, /b\.created_at\.localeCompare\(a\.created_at\)/)
})



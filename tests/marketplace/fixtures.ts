import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { privateKeyToAccount } from 'viem/accounts'
import { OPERATION_AUTH_DOMAIN, OPERATION_AUTH_HEADER, OPERATION_AUTH_SECONDS, OPERATION_AUTH_TYPES,
  authorizationMessage, encodeAuthorizationProof, requestPayload } from '../../src/lib/marketplace/operation-authorization'
import type { Hex } from 'viem'
export const alice = privateKeyToAccount(`0x${'11'.repeat(32)}`)
export const bob = privateKeyToAccount(`0x${'22'.repeat(32)}`)
export const origin = 'https://mahshar.xyz'
export const state = { tables: {} as Record<string, Record<string, any>[]>, upstream: 0, settled: 0,
  rateLimitError: false, rateLimitAllowed: true,
  rateLimiter: null as null | ((buckets: Array<{ key_hash: string; limit: number; window_seconds: number }>) => boolean), failApiCallInsert: false, failApiCallRead: false, pruneCalls: 0, pruneResult: 0,
  failListingInsert: false, deletedAtColumn: true, listingDeleteError: null as { code: string; message: string } | null,
  listingUpdateError: null as { code: string; message: string } | null, urlValidationCalls: 0, queryInSizes: [] as number[],
  dashboardRpcCalls: [] as string[], dashboardStatistics: null as Record<string, unknown> | null,
  dashboardCallGroups: null as Record<string, unknown> | null,
  dashboardEarningsByApi: null as Record<string, unknown> | null,
  authPruneCalls: 0, authPruneResult: { challenges: 0, sessions: 0 } }
export function reset() {
  state.upstream = 0; state.settled = 0; state.urlValidationCalls = 0
  state.rateLimitError = false; state.rateLimitAllowed = true; state.rateLimiter = null
  state.failApiCallInsert = false; state.failApiCallRead = false; state.failListingInsert = false
  state.deletedAtColumn = true; state.listingDeleteError = null; state.listingUpdateError = null
  state.queryInSizes = []; state.dashboardRpcCalls = []; state.dashboardStatistics = null; state.dashboardCallGroups = null; state.dashboardEarningsByApi = null
  state.pruneCalls = 0; state.pruneResult = 0
  state.authPruneCalls = 0; state.authPruneResult = { challenges: 0, sessions: 0 }
  state.tables = { api_listings: [], api_calls: [], purchases: [], credit_balances: [], seller_withdrawals: [],
    x402_settlement_attempts: [], withdraw_used_nonces: [], wallet_auth_challenges: [], wallet_sessions: [] }
}
export function sessionHeaders(account = alice, options: { expired?: boolean; revoked?: boolean; token?: string } = {}) {
  const token = options.token ?? randomBytes(32).toString('base64url')
  state.tables.wallet_sessions.push({ id: randomUUID(), token_hash: createHash('sha256').update(token).digest('hex'),
    wallet: account.address.toLowerCase(), created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + (options.expired ? -60_000 : 8 * 60 * 60 * 1000)).toISOString(),
    revoked_at: options.revoked ? new Date().toISOString() : null })
  return { origin, cookie: `mahshar_session=${token}` }
}
let nonceCounter = 0
export async function operationHeaders(path: string, method = 'GET', body?: unknown, account = alice, options: { issuedAt?: number; nonce?: Hex } = {}) {
  const url = new URL(path, origin)
  const issuedAt = options.issuedAt ?? Math.floor(Date.now() / 1000)
  const deadline = issuedAt + OPERATION_AUTH_SECONDS
  const nonce = options.nonce ?? (`0x${(++nonceCounter).toString(16).padStart(64, '0')}` as Hex)
  const message = authorizationMessage({ wallet: account.address.toLowerCase() as `0x${string}`, method, url,
    payload: requestPayload(url, method, body === undefined ? null : JSON.stringify(body)), nonce, issuedAt, deadline })
  const signature = await account.signTypedData({ domain: OPERATION_AUTH_DOMAIN, types: OPERATION_AUTH_TYPES,
    primaryType: 'MahsharAuthorization', message })
  return { origin, [OPERATION_AUTH_HEADER]: encodeAuthorizationProof({
    wallet: account.address.toLowerCase() as `0x${string}`, nonce, issuedAt, deadline, signature,
  }) }
}
class Query {
  predicates: ((r: Record<string, any>) => boolean)[] = []
  columns = '*'; take = Infinity; skip = 0; singleRow = false; countMode = false; head = false
  orderBy: Array<{ key: string; ascending: boolean }> = []
  mutation?: { kind: string; value?: Record<string, any> }
  constructor(readonly table: string) {}
  select(columns = '*', options?: { count?: string; head?: boolean }) {
    this.columns = columns; this.countMode = options?.count === 'exact'; this.head = options?.head === true; return this
  }
  eq(key: string, value: unknown) { this.predicates.push(r => {
    if (key.startsWith('api_listings.')) {
      const listing = (state.tables.api_listings ?? []).find(candidate => candidate.id === r.api_id)
      return listing?.[key.slice('api_listings.'.length)] === value
    }
    const parts = key.split('.')
    let candidate: unknown = r
    for (const part of parts) candidate = candidate && typeof candidate === 'object' ? (candidate as Record<string, unknown>)[part] : undefined
    if (candidate && value && typeof candidate === 'object') {
      return JSON.stringify(candidate) === (typeof value === 'string' ? value : JSON.stringify(value))
    }
    return candidate === value
  }); return this }
  ilike(key: string, value: string) {
    // SQL LIKE: % and _ are wildcards unless escaped with a backslash.
    const source = value.replace(/\\([\s\S])|[%_]|[.*+?^${}()|[\]\\]/g, (match, escaped) =>
      escaped !== undefined ? escaped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : match === '%' ? '[\\s\\S]*' : match === '_' ? '[\\s\\S]' : `\\${match}`)
    const pattern = new RegExp(`^${source}$`, 'i')
    this.predicates.push(r => pattern.test(String(r[key]))); return this
  }
  filter(key: string, op: string, value: unknown) { return op === 'is' ? this.is(key, value) : this.eq(key, value) }
  usesDeletedAt = false
  is(key: string, value: unknown) { this.usesDeletedAt ||= key === 'deleted_at'; this.predicates.push(r => (r[key] ?? null) === value); return this }
  not(key: string, _op: string, value: unknown) { this.usesDeletedAt ||= key === 'deleted_at'; this.predicates.push(r => (r[key] ?? null) !== value); return this }
  in(key: string, values: unknown[]) {
    if ((this.table === 'purchases' && key === 'api_id') || (this.table === 'api_calls' && key === 'api_id')) state.queryInSizes.push(values.length)
    this.predicates.push(r => values.includes(r[key])); return this
  }
  gte(key: string, value: unknown) { this.predicates.push(r => r[key] >= (value as any)); return this }
  gt(key: string, value: unknown) { this.predicates.push(r => r[key] > (value as any)); return this }
  lte(key: string, value: unknown) { this.predicates.push(r => r[key] <= (value as any)); return this }
  order(key: string, options?: { ascending?: boolean }) { this.orderBy.push({ key, ascending: options?.ascending !== false }); return this }
  limit(n: number) { this.take = n; return this }
  range(from: number, to: number) { this.skip = from; this.take = to - from + 1; return this }
  single<T = unknown>() { this.singleRow = true; return this as Query & PromiseLike<{ data: T; error: null }> }
  maybeSingle() { this.singleRow = true; return this }
  update(value: Record<string, any>) { this.mutation = { kind: 'update', value }; return this }
  delete() { this.mutation = { kind: 'delete' }; return this }
  insert(value: Record<string, any>) { this.mutation = { kind: 'insert', value }; return this }
  then(resolve: (value: any) => unknown) {
    if (this.table === 'api_calls' && !this.mutation && state.failApiCallRead) {
      return Promise.resolve({ data: null, error: { code: 'XX000', message: 'sensitive storage detail' } }).then(resolve)
    }
    let table = state.tables[this.table] ?? []
    if (this.table === 'api_listings') {
      const fail = (error: { code: string; message: string }) => Promise.resolve({ data: null, error, count: null }).then(resolve)
      if (this.usesDeletedAt && !state.deletedAtColumn) return fail({ code: '42703', message: 'column api_listings.deleted_at does not exist' })
      if (this.mutation?.kind === 'update' && state.listingUpdateError) return fail(state.listingUpdateError)
      if (this.mutation?.kind === 'delete') {
        if (state.listingDeleteError) return fail(state.listingDeleteError)
        // The real references have no ON DELETE action, so Postgres refuses the delete.
        const referenced = table.filter(r => this.predicates.every(p => p(r))).some(r =>
          ['api_calls', 'purchases', 'x402_settlement_attempts'].some(name => (state.tables[name] ?? []).some(row => row.api_id === r.id)))
        if (referenced) return fail({ code: '23503', message: 'update or delete on table "api_listings" violates foreign key constraint' })
      }
    }
    if (this.mutation?.kind === 'insert') {
      if (this.table === 'api_listings' && state.failListingInsert) {
        return Promise.resolve({ data: null, error: { code: 'XX000', message: 'sensitive database detail' } }).then(resolve)
      }
      if (this.table === 'api_calls' && state.failApiCallInsert) {
        return Promise.resolve({ data: null, error: { code: 'XX000', message: 'injected api_calls failure' } }).then(resolve)
      }
      if (this.table === 'withdraw_used_nonces' && table.some(row => row.nonce === this.mutation!.value!.nonce)) {
        return Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate nonce' } }).then(resolve)
      }
      const row = { id: randomUUID(), created_at: new Date().toISOString(), verified_at: null, method: 'GET',
        auth_param_name: null, encrypted_key: null, ...this.mutation.value }
      table.push(row as any); table = [row as any]
    }
    let rows = table.filter(r => this.predicates.every(p => p(r))) as Record<string, any>[]
    const count = rows.length
    if (this.orderBy.length > 0) {
      rows = [...rows].sort((a, b) => {
        for (const { key, ascending } of this.orderBy) {
          const comparison = String(a[key] ?? '').localeCompare(String(b[key] ?? ''))
          if (comparison !== 0) return comparison * (ascending ? 1 : -1)
        }
        return 0
      })
    }
    rows = rows.slice(this.skip, this.skip + this.take)
    if (this.mutation?.kind === 'update') rows.forEach(r => Object.assign(r, this.mutation!.value))
    if (this.mutation?.kind === 'delete') state.tables[this.table] = table.filter(r => !rows.includes(r))
    rows = rows.map(r => {
      const selected = this.columns === '*' || this.columns.includes('(')
        ? { ...(this.table === 'api_listings' && this.columns === '*' && state.deletedAtColumn ? { deleted_at: null } : {}), ...structuredClone(r) }
        : Object.fromEntries(this.columns.split(',').map(k => {
          const json = /^(\w+):(\w+)->>(\w+)$/.exec(k.trim())
          return json ? [json[1], r[json[2]]?.[json[3]] ?? null] : [k.trim(), structuredClone(r[k.trim()])]
        }))
      if (this.columns.includes('api_listings!inner(')) {
        const listing = (state.tables.api_listings ?? []).find(candidate => candidate.id === r.api_id)
        selected.api_listings = listing ? { name: listing.name } : null
      }
      return selected
    })
    return Promise.resolve({ data: this.head ? null : this.singleRow ? rows[0] ?? null : rows, error: null,
      ...(this.countMode ? { count } : {}) }).then(resolve)
  }
}
export function createServiceClient() {
  return { from: (name: string) => new Query(name), rpc: async (name: string, args: Record<string, any>) => {
    if (state.rateLimiter && name.startsWith('mahshar_take_rate_limit')) {
      const allowed = state.rateLimiter(args.p_buckets ?? [{ key_hash: args.p_key_hash, limit: args.p_limit, window_seconds: args.p_window_seconds }])
      return { data: [{ allowed, remaining: 0, retry_after_seconds: allowed ? 0 : 60 }], error: null }
    }
    if (name === 'mahshar_take_rate_limit') {
      if (state.rateLimitError) return { data: null, error: { message: 'limiter unavailable' } }
      return { data: [{ allowed: state.rateLimitAllowed, remaining: state.rateLimitAllowed ? Number(args.p_limit) - 1 : 0,
        retry_after_seconds: state.rateLimitAllowed ? 0 : 12 }], error: null }
    }
    if (name === 'mahshar_take_rate_limits') {
      if (state.rateLimitError) return { data: null, error: { message: 'limiter unavailable' } }
      const buckets = args.p_buckets as Array<{ limit: number }>
      return { data: [{ allowed: state.rateLimitAllowed,
        remaining: state.rateLimitAllowed ? Math.min(...buckets.map(bucket => Number(bucket.limit) - 1)) : 0,
        retry_after_seconds: state.rateLimitAllowed ? 0 : 12 }], error: null }
    }
    if (name === 'mahshar_agent_listing_stats') {
      const ids = new Set(args.p_api_ids as string[])
      const grouped = new Map<string, { api_id: string; total_calls: number; successful_calls: number; total_latency: number }>()
      for (const row of state.tables.api_calls ?? []) {
        if (!ids.has(row.api_id)) continue
        const value = grouped.get(row.api_id) ?? { api_id: row.api_id, total_calls: 0, successful_calls: 0, total_latency: 0 }
        value.total_calls++
        if (row.success) value.successful_calls++
        value.total_latency += Number(row.latency_ms)
        grouped.set(row.api_id, value)
      }
      return { data: [...grouped.values()].map(value => ({ ...value, avg_latency_ms: value.total_latency / value.total_calls })), error: null }
    }
    if (name === 'mahshar_prune_api_call_responses') {
      state.pruneCalls++
      if (Number(args.p_limit) !== 1000) return { data: null, error: { message: 'invalid prune bound' } }
      return { data: state.pruneResult, error: null }
    }
    if (name === 'mahshar_prune_wallet_auth') {
      state.authPruneCalls++
      if (Number(args.p_limit) !== 1000) return { data: null, error: { message: 'invalid prune bound' } }
      return { data: state.authPruneResult, error: null }
    }
    if (name === 'dashboard_seller_statistics') {
      state.dashboardRpcCalls.push(name)
      return { data: state.dashboardStatistics, error: null }
    }
    if (name === 'dashboard_seller_statistics_for_apis') {
      state.dashboardRpcCalls.push(name)
      return { data: state.dashboardStatistics, error: null }
    }
    if (name === 'dashboard_seller_call_groups') {
      state.dashboardRpcCalls.push(name)
      return { data: state.dashboardCallGroups, error: null }
    }
    if (name === 'dashboard_seller_call_groups_for_apis') {
      state.dashboardRpcCalls.push(name)
      return { data: state.dashboardCallGroups, error: null }
    }
    if (name === 'dashboard_seller_earnings_by_api') {
      state.dashboardRpcCalls.push(name)
      return { data: state.dashboardEarningsByApi, error: null }
    }
    if (name === 'dashboard_seller_earnings_for_apis') {
      state.dashboardRpcCalls.push(name)
      return { data: state.dashboardEarningsByApi, error: null }
    }
    if (name === 'mahshar_reserve_seller_withdrawal') {
      const wallet = String(args.p_seller_wallet).toLowerCase()
      const listingIds = new Set((state.tables.api_listings ?? []).filter(row => String(row.seller_wallet).toLowerCase() === wallet).map(row => row.id))
      const earned = (state.tables.purchases ?? []).filter(row => listingIds.has(row.api_id))
        .reduce((sum, row) => sum + Number(row.seller_share_usdc ?? 0), 0)
      const consumed = (state.tables.seller_withdrawals ?? []).filter(row => String(row.seller_wallet).toLowerCase() === wallet &&
        ['pending_mint', 'submission_unknown', 'mint_unknown', 'minted', 'failed'].includes(row.status))
        .reduce((sum, row) => sum + Number(row.amount_usdc), 0)
      if (Number(args.p_amount_usdc) > earned - consumed) return { data: null, error: { message: 'insufficient withdrawal balance' } }
      const row = { id: randomUUID(), seller_wallet: wallet, network_id: args.p_network_id, amount_usdc: args.p_amount_usdc,
        net_amount_usdc: args.p_amount_usdc, gas_cost_usdc: 0, burn_intent: {}, status: 'pending_mint', created_at: new Date().toISOString() }
      state.tables.seller_withdrawals.push(row)
      return { data: row, error: null }
    }
    throw new Error(`Unexpected test RPC: ${name}`)
  } }
}

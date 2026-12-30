import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NextRequest } from 'next/server'
import { privateKeyToAccount } from 'viem/accounts'
import { encryptKey } from '../../src/lib/crypto'
import { POST as verify } from '../../src/app/api/apis/[id]/verify/route'
import { alice, origin, reset, sessionHeaders, state } from './fixtures'
import { resetVerificationState, verificationState } from './verification-contract-register.mjs'
import { LISTING_VERIFICATION_TIMEOUT_MS } from '../../src/lib/marketplace/listing-verification-timeout'

test('verification executes the declared representative query and injects all four auth models afterward', async () => {
  const models = [
    { auth_type: 'public', auth_param_name: null, encrypted_key: null },
    { auth_type: 'apikey', auth_param_name: null, encrypted_key: encryptKey('stored-secret') },
    { auth_type: 'bearer', auth_param_name: null, encrypted_key: encryptKey('stored-secret') },
    { auth_type: 'queryparam', auth_param_name: 'api_key', encrypted_key: encryptKey('stored-secret') },
  ] as const
  for (const model of models) {
    reset(); resetVerificationState()
    const row = { id: 'representative', seller_wallet: alice.address.toLowerCase(), name: 'API', description: 'description', category: 'Data',
      endpoint_url: 'https://anewone.xyz/api/basedbot/tokens', method: 'GET', is_active: false, verified_at: null,
      price_per_call: 0.1, example_request: '{"limit":10,"sort":"volume24h"}', example_response: '{}',
      dynamic_path_supported: false, path_parameters: [], query_parameters: [
        { name: 'limit', type: 'integer', maximum: 100, example: 10 },
        { name: 'sort', enum: ['volume24h'], example: 'volume24h' },
      ], ...model }
    state.tables.api_listings.push(row)
    const request = new NextRequest(`${origin}/api/apis/representative/verify`, {
      method: 'POST', headers: sessionHeaders(),
    })
    const response = await verify(request, { params: Promise.resolve({ id: 'representative' }) })
    assert.equal(response.status, 200, model.auth_type)
    assert.equal(verificationState.timeoutMs, 15_000)
    assert.equal(verificationState.timeoutMs, LISTING_VERIFICATION_TIMEOUT_MS)
    const url = new URL(verificationState.url!)
    assert.equal(url.searchParams.get('limit'), '10')
    assert.equal(url.searchParams.get('sort'), 'volume24h')
    assert.equal(url.searchParams.get('api_key'), model.auth_type === 'queryparam' ? 'stored-secret' : null)
    const headers = verificationState.init?.headers as Record<string, string>
    assert.equal(headers['x-api-key'], model.auth_type === 'apikey' ? 'stored-secret' : undefined)
    assert.equal(headers.authorization, model.auth_type === 'bearer' ? 'Bearer stored-secret' : undefined)
    assert.ok(row.verified_at)
  }
})

test('verification cannot be inherited when the representative request changes in flight', async () => {
  reset(); resetVerificationState()
  const row = { id: 'representative', seller_wallet: alice.address.toLowerCase(), name: 'API', description: 'description', category: 'Data',
    endpoint_url: 'https://seller.example/data', method: 'POST', auth_type: 'public', auth_param_name: null,
    encrypted_key: null, is_active: false, verified_at: null, price_per_call: 0.1,
    example_request: '{"value":1}', example_response: '{}', expected_status_codes: null, body_required: true,
    dynamic_path_supported: false, path_parameters: [], query_parameters: [] }
  state.tables.api_listings.push(row)
  verificationState.beforeResponse = () => { row.example_request = '{"value":2}' }
  const request = new NextRequest(`${origin}/api/apis/representative/verify`, {
    method: 'POST', headers: sessionHeaders(),
  })
  const response = await verify(request, { params: Promise.resolve({ id: 'representative' }) })
  assert.equal(response.status, 409)
  assert.equal(row.verified_at, null)
})

async function withVerifyLimits(run: (h: {
  seller: (n: number) => typeof alice
  listing: (id: string, account: typeof alice) => void
  call: (id: string, account: typeof alice, ip?: string) => Promise<Response>
  outgoing: () => number
  advance: (seconds: number) => void
}) => Promise<void>) {
  reset(); resetVerificationState()
  const previousVercel = process.env.VERCEL
  process.env.VERCEL = '1'
  let now = 0, sent = 0
  const counts = new Map<string, number>()
  state.rateLimiter = buckets => buckets.map(bucket => {
    const key = `${bucket.key_hash}:${Math.floor(now / bucket.window_seconds)}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    return counts.get(key)! <= bucket.limit
  }).every(Boolean)
  verificationState.beforeResponse = () => { sent++ }
  try {
    await run({
      seller: n => privateKeyToAccount(`0x${(n + 1000).toString(16).padStart(64, '0')}`),
      listing: (id, account) => { state.tables.api_listings.push({ id, seller_wallet: account.address.toLowerCase(), name: 'API',
        description: 'description', category: 'Data', endpoint_url: 'https://seller.example/data', method: 'GET', auth_type: 'public',
        auth_param_name: null, encrypted_key: null, is_active: false, verified_at: null, price_per_call: 0.1,
        example_request: null, expected_status_codes: null, dynamic_path_supported: false, path_parameters: null, query_parameters: null }) },
      call: (id, account, ip = '203.0.113.7') => verify(new NextRequest(`${origin}/api/apis/${id}/verify`, {
        method: 'POST', headers: { ...sessionHeaders(account), 'x-vercel-forwarded-for': ip },
      }), { params: Promise.resolve({ id }) }),
      outgoing: () => sent,
      advance: seconds => { now += seconds },
    })
  } finally {
    resetVerificationState(); state.rateLimiter = null
    if (previousVercel === undefined) delete process.env.VERCEL
    else process.env.VERCEL = previousVercel
  }
}

test('one IP gets 20 verifications per minute in total across wallets and listings', async () => {
  await withVerifyLimits(async ({ seller, listing, call, outgoing, advance }) => {
    for (let n = 0; n < 22; n++) listing(`listing-${n}`, seller(n))
    for (let n = 0; n < 20; n++) assert.equal((await call(`listing-${n}`, seller(n))).status, 200)
    assert.equal(outgoing(), 20)

    const blocked = await call('listing-20', seller(20))
    assert.equal(blocked.status, 429)
    assert.equal(blocked.headers.get('retry-after'), '60')
    assert.deepEqual(await blocked.json(), { error: 'rate_limited', retry_after_seconds: 60 })
    assert.equal(outgoing(), 20, 'a blocked call must not reach the target')

    assert.equal((await call('listing-21', seller(21), '198.51.100.9')).status, 200, 'another IP is not affected')
    assert.equal(outgoing(), 21)

    advance(60)
    assert.equal((await call('listing-20', seller(20))).status, 200, 'the next window starts fresh')
    assert.equal(outgoing(), 22)
  })
})

test('one wallet is still limited to 10 verifications per minute', async () => {
  await withVerifyLimits(async ({ listing, call, outgoing }) => {
    for (let n = 0; n < 11; n++) listing(`listing-${n}`, alice)
    for (let n = 0; n < 10; n++) assert.equal((await call(`listing-${n}`, alice)).status, 200)
    assert.equal((await call('listing-10', alice)).status, 429)
    assert.equal(outgoing(), 10)
  })
})

test('one seller can verify 5 listings in a row', async () => {
  await withVerifyLimits(async ({ listing, call, outgoing }) => {
    for (let n = 0; n < 5; n++) listing(`listing-${n}`, alice)
    for (let n = 0; n < 5; n++) assert.equal((await call(`listing-${n}`, alice)).status, 200)
    assert.equal(outgoing(), 5)
  })
})

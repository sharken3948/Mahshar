import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listingProxyEntry } from '../../src/lib/marketplace/proxy-entry'
import { agentExecutionContract } from '../../src/lib/marketplace/agent-contract'
import { readFileSync } from 'node:fs'
import { NextRequest } from 'next/server'
import { GET as discover } from '../../src/app/api/agent/discover/route'
import { POST as match } from '../../src/app/api/ai/match/route'
import { GET as openapi } from '../../src/app/api/openapi/route'
import { createDiscoveryClient } from '../../src/lib/mcp/discovery-client'
import { listingDiscoveryBytes, MAX_LISTING_DISCOVERY_BYTES } from '../../src/lib/marketplace/listing-limits'
import { reset, state } from './fixtures'

test('agent discovery publishes listing methods and selects only compatible proxy routes', async () => {
  const byMethod = Object.fromEntries(['GET', 'POST', 'PUT', 'DELETE'].map(method => [
    method, listingProxyEntry(`${method.toLowerCase()}-listing`, method),
  ]))

  for (const method of ['GET', 'POST']) {
    assert.equal(byMethod[method].proxy_style, 'path')
    assert.match(byMethod[method].proxy_url, new RegExp(`/api/proxy/${method.toLowerCase()}-listing$`))
  }
  for (const method of ['PUT', 'DELETE']) {
    assert.equal(byMethod[method].proxy_style, 'envelope')
    assert.equal(byMethod[method].proxy_url, 'https://mahshar.xyz/api/proxy')
  }
})

test('agent execution contract is self-describing without guessing legacy schemas or exposing seller endpoints', () => {
  const dynamicDelete = agentExecutionContract({
    id: 'delete-listing', method: 'DELETE', example_request: '{"reason":"test"}',
    example_response: '{"ok":true}', dynamic_path_supported: true,
    body_required: false, request_schema: null, response_schema: null,
    query_parameters: [{ name: 'mode', enum: ['server-error'] }], path_parameters: null,
  })
  assert.equal(dynamicDelete.proxy_style, 'envelope')
  assert.equal(dynamicDelete.request.outer_method, 'POST')
  assert.equal(dynamicDelete.request.body.delete_body_supported, true)
  assert.equal(dynamicDelete.request.body.schema, null)
  assert.deepEqual(dynamicDelete.request.body.example, { reason: 'test' })
  assert.equal(dynamicDelete.request.dynamic_path.transport, 'envelope.path')
  assert.equal(dynamicDelete.request.query_transport, 'envelope.path query string')
  assert.equal(JSON.stringify(dynamicDelete).includes('endpoint_url'), false)
})

test('public OpenAPI covers v2 payment, delivery, capability, and all supported methods', () => {
  const document = readFileSync('openapi.yaml', 'utf8')
  for (const token of ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE', 'purchase_access_token',
    'x-mahshar-purchase-access', '/api/payments/reconcile', 'FAILED_RETRYABLE',
    'GET, POST, PUT, DELETE', 'maxProperties: 0']) assert.match(document, new RegExp(token))
  assert.doesNotMatch(document, /maxAmountRequired|request_body|PATCH/)
})

test('OpenAPI is served publicly with a machine-readable media type', async () => {
  const response = await openapi()
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /application\/yaml/)
  assert.match(await response.text(), /^openapi: 3\.1\.0/m)
})

test('served OpenAPI substitutes MARKETPLACE_ORIGIN rather than request or template hosts', async () => {
  const previous = process.env.MARKETPLACE_ORIGIN
  process.env.MARKETPLACE_ORIGIN = 'https://staging.mahshar.example'
  try {
    const response = await openapi()
    const document = await response.text()
    assert.match(document, /- url: https:\/\/staging\.mahshar\.example/)
    assert.equal(document.includes('https://mahshar.xyz'), false)
  } finally {
    process.env.MARKETPLACE_ORIGIN = previous
  }
})

test('agent discovery route emits the safe executable contract and pagination without seller configuration', async () => {
  reset()
  state.tables.api_listings.push({
    id: 'listing-id', name: 'Fixture', description: 'Fixture API', category: 'Data', price_per_call: 0.001,
    payment_model: 'pay-per-call', auth_type: 'apikey', method: 'PUT', endpoint_url: 'https://secret-upstream.example',
    encrypted_key: 'encrypted-secret', auth_param_name: 'secret_name', example_request: '{"value":1}', example_response: '{"ok":true}',
    score: 9, verified_at: '2026-09-26T00:00:00Z', created_at: '2026-09-26T00:00:00Z', is_active: true,
    request_schema: { type: 'object' }, response_schema: null, body_required: true,
    dynamic_path_supported: false, path_parameters: null, query_parameters: null,
  })
  const response = await discover(new NextRequest('https://mahshar.xyz/api/agent/discover?limit=25&offset=0'))
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.openapi_url, 'https://mahshar.xyz/api/openapi')
  assert.equal(payload.payment_recipient, `0x${'44'.repeat(20)}`)
  assert.deepEqual(payload.pagination, { limit: 25, offset: 0, returned: 1, next_offset: null })
  assert.equal(payload.apis[0].method, 'PUT'); assert.equal(payload.apis[0].proxy_style, 'envelope')
  assert.equal(payload.apis[0].payment_model, 'x402-pay-per-call')
  assert.equal(payload.apis[0].request.body.required, true)
  assert.deepEqual(payload.apis[0].request.example.body, { value: 1 })
  const serialized = JSON.stringify(payload)
  assert.doesNotMatch(serialized, /secret-upstream|encrypted-secret|secret_name|endpoint_url|encrypted_key|auth_param_name/)
})

test('Anewone discovery example is executable and never advertises GET input as a body', async () => {
  reset()
  state.tables.api_listings.push({
    id: 'anewone', name: 'A NEW ONE', description: 'Basedbot tokens', category: 'Data', price_per_call: 0.001,
    payment_model: 'pay-per-call', auth_type: 'public', auth_param_name: null, method: 'GET',
    endpoint_url: 'https://anewone.xyz/api/basedbot/tokens', encrypted_key: null,
    example_request: '{"limit":10,"sort":"volume24h"}', example_response: '{"tokens":[]}', score: 9,
    verified_at: '2026-09-28T00:00:00Z', created_at: '2026-09-28T00:00:00Z', is_active: true,
    request_schema: null, response_schema: null, body_required: false, dynamic_path_supported: false,
    path_parameters: [], query_parameters: [
      { name: 'limit', type: 'integer', minimum: 1, maximum: 100, example: 10 },
      { name: 'sort', enum: ['volume24h', 'volumeAll', 'marketCap', 'fdv', 'liquidity', 'trades24h', 'holders', 'age', 'created'], example: 'volume24h' },
    ],
  })
  const response = await discover(new NextRequest('https://mahshar.xyz/api/agent/discover'))
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.apis.length, 1)
  const contract = payload.apis[0]
  assert.equal(contract.request.body.supported, false)
  assert.equal(contract.request.body.example, null)
  assert.deepEqual(contract.request.example.query_values, { limit: '10', sort: 'volume24h' })
  assert.equal(contract.request.example.proxy_url,
    'https://mahshar.xyz/api/proxy/anewone?limit=10&sort=volume24h')
  assert.equal(JSON.stringify(contract).includes('anewone.xyz'), false)
})

test('legacy active listing with impossible example is excluded from machine discovery', async () => {
  reset()
  state.tables.api_listings.push({
    id: 'invalid', name: 'Invalid', description: 'Invalid contract', category: 'Data', price_per_call: 0.001,
    payment_model: 'pay-per-call', auth_type: 'public', auth_param_name: null, method: 'GET',
    endpoint_url: 'https://anewone.xyz/api/basedbot/tokens', encrypted_key: null,
    example_request: '{"status":"active"}', example_response: '{}', verified_at: '2026-09-28T00:00:00Z',
    created_at: '2026-09-28T00:00:00Z', is_active: true, body_required: false, dynamic_path_supported: false,
    path_parameters: [], query_parameters: [{ name: 'limit', type: 'integer', example: 10 }],
  })
  const original = console.error
  console.error = () => {}
  try {
    const payload = await (await discover(new NextRequest('https://mahshar.xyz/api/agent/discover'))).json()
    assert.deepEqual(payload.apis, [])
  } finally { console.error = original }
})

test('machine URLs ignore a spoofed request Host and use MARKETPLACE_ORIGIN', async () => {
  reset()
  const response = await discover(new NextRequest('https://attacker.example/api/agent/discover', {
    headers: { host: 'attacker.example', 'x-forwarded-host': 'attacker.example' },
  }))
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.openapi_url, 'https://mahshar.xyz/api/openapi')
  assert.equal(payload.proxy_urls.envelope, 'https://mahshar.xyz/api/proxy')
  assert.equal(JSON.stringify(payload).includes('attacker.example'), false)
})

test('agent discovery and AI matching list the networks PAYMENT_NETWORKS enables, with Arc as the default', async () => {
  reset()
  const verifyingContract = '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE'
  const entry = (chainId: number, label: string, usdc_asset: string) => ({
    network: `eip155:${chainId}`, label, chainId, usdc_asset,
    payment_domain: { name: 'GatewayWalletBatched', version: '1', chainId, verifyingContract },
    gateway_api: 'https://gateway-api.circle.com',
  })
  const arc = entry(5042, 'Arc Mainnet', '0x3600000000000000000000000000000000000000')
  const base = entry(8453, 'Base', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
  const polygon = entry(137, 'Polygon PoS', '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359')
  try {
    for (const [value, networks] of [[undefined, [arc]], ['eip155:1', [arc]], ['eip155:5042,eip155:8453', [arc, base]],
      ['eip155:5042,eip155:8453,eip155:137', [arc, base, polygon]]] as const) {
      if (value === undefined) delete process.env.PAYMENT_NETWORKS
      else process.env.PAYMENT_NETWORKS = value
      const payload = await (await discover(new NextRequest('https://mahshar.xyz/api/agent/discover'))).json()
      assert.equal(JSON.stringify(payload.networks), JSON.stringify(networks), String(value))
      assert.equal(payload.network, arc.network)
      assert.equal(payload.usdc_asset, arc.usdc_asset)
      assert.deepEqual(payload.payment_domain, arc.payment_domain)
      const matched = await match(new NextRequest('https://mahshar.xyz/api/ai/match', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'weather' }),
      }))
      assert.equal(matched.status, 200)
      const matchedPayload = await matched.json()
      assert.equal(matchedPayload.network, arc.network)
      assert.deepEqual(matchedPayload.networks, networks, String(value))
    }
  } finally { delete process.env.PAYMENT_NETWORKS }
})

test('MCP still reads a page of 100 listings that are all at the discovery size limit', async () => {
  const shapes = [
    (size: number) => ({ method: 'GET', example_response: 'x'.repeat(size) }),
    (size: number) => ({ method: 'GET', example_response: '"'.repeat(size) }),
    (size: number) => ({ method: 'POST', example_request: JSON.stringify({ a: 'x'.repeat(size) }) }),
    (size: number) => ({ method: 'DELETE', example_request: JSON.stringify({ a: 'x'.repeat(size) }) }),
  ]
  for (const shape of shapes) {
    reset()
    const listing = (size: number) => ({ name: 'Large', description: 'Large fixture', category: 'Data', price_per_call: 0.001,
      payment_model: 'pay-per-call', auth_type: 'public', auth_param_name: null, endpoint_url: 'https://seller.example/data',
      score: 9, verified_at: '2026-09-26T00:00:00Z', created_at: '2026-09-26T00:00:00Z', is_active: true, body_required: false,
      dynamic_path_supported: false, path_parameters: null, query_parameters: null, request_schema: null, response_schema: null,
      example_request: null, example_response: null, ...shape(size) })
    let size = 0
    for (let step = 16_384; step >= 1; step /= 2) if (listingDiscoveryBytes(listing(size + step)) <= MAX_LISTING_DISCOVERY_BYTES) size += step
    assert.ok(listingDiscoveryBytes(listing(size + 1)) > MAX_LISTING_DISCOVERY_BYTES)
    state.tables.api_listings.push(...Array.from({ length: 100 }, (_, index) => ({
      ...listing(size), id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}` })))
    const client = createDiscoveryClient({ origin: 'https://mahshar.xyz',
      fetcher: (async (url: URL) => discover(new NextRequest(url))) as unknown as typeof fetch })
    assert.equal((await client.page(100, 0)).apis.length, 100)
  }
})

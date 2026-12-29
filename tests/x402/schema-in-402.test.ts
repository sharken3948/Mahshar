import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { NextRequest } from 'next/server.js'
import { decodePaymentRequiredHeader } from '@x402/core/http'
import { z } from 'zod'
import { state } from './integration-fixture'
import { apiId, MemoryStore, payer, payment } from './fixture'
import { build402Response } from '../../src/lib/gateway'
import { bazaarExtension } from '../../src/lib/marketplace/bazaar-extension'
import { GET, POST } from '../../src/app/api/proxy/[api_id]/route'
import { POST as envelope } from '../../src/app/api/proxy/route'

type Json = any
const [anewone] = JSON.parse(readFileSync('tests/agent/circle-showcase.fixture.json', 'utf8'))
const context = { params: Promise.resolve({ api_id: apiId }) }
const url = `https://mahshar.xyz/api/proxy/${apiId}`
const decode = (response: Response): Json => JSON.parse(Buffer.from(response.headers.get('payment-required')!, 'base64').toString())
const base = { endpoint_url: 'https://seller.example/execute', auth_type: 'public', auth_param_name: null, dynamic_path_supported: false, path_parameters: null }
const get = { ...base, method: 'GET', query_parameters: anewone.request.query_parameters }
const bodySchema = { type: 'object', required: ['address'], properties: { address: { type: 'string', description: 'Wallet address' } } }
const post = { ...base, method: 'POST', query_parameters: null, request_schema: bodySchema, example_request: '{"address":"0x1"}' }

function reset(method: 'GET' | 'POST') {
  Object.assign(state, { store: new MemoryStore(), storageReady: true, settled: 0, proxied: 0, verified: 0, upstreamStatus: 200, deliveryOutcome: undefined,
    listingMethod: method, listingPrice: 0.001, listingActive: true, listingBodyRequired: false, listingDynamicPath: false, listingPathParameters: null,
    listingRequestSchema: method === 'POST' ? bodySchema : null, listingExampleRequest: method === 'POST' ? post.example_request : null,
    listingQueryParameters: method === 'GET' ? get.query_parameters : null })
}
function assertValid(extension: Json) {
  assert.deepEqual(Object.keys(extension), ['info', 'schema'])
  assert.equal(extension.schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
  const result = z.fromJSONSchema(extension.schema).safeParse(extension.info)
  assert.ok(result.success, result.error?.message)
}

test('the schema is purely additive: every other challenge field is identical', () => {
  for (const price of [0.001, 0.1, 1.234567]) {
    const plain = decode(build402Response(price, url))
    const described = decode(build402Response(price, url, bazaarExtension(get)))
    assert.deepEqual(described.accepts, plain.accepts)
    assert.equal(described.accepts[0].amount, plain.accepts[0].amount)
    assert.equal(described.accepts[0].maxTimeoutSeconds, 604900)
    assert.ok(described.extensions.bazaar)
    delete described.extensions.bazaar
    assert.deepEqual(described, plain)
  }
  assert.equal(decode(build402Response(0.001, url)).accepts[0].amount, '1100')
})

test('GET 402 carries described query parameters and stays readable by the x402 SDK', async () => {
  reset('GET')
  const response = await GET(new NextRequest(`${url}?limit=1`), context)
  assert.equal(response.status, 402)
  assert.deepEqual(await response.json(), {})
  const challenge = decode(response)
  assert.deepEqual(challenge.accepts, decode(build402Response(0.001)).accepts)
  assert.equal(challenge.resource.url, `${url}?limit=1`)
  const { bazaar } = challenge.extensions
  assertValid(bazaar)
  assert.deepEqual(bazaar.info.input, { type: 'http', method: 'GET', queryParams: { limit: 1, sort: 'volume24h', graduated: false, q: 'NOAH' } })
  const fields = bazaar.schema.properties.input.properties.queryParams.properties
  assert.deepEqual(Object.keys(fields), ['limit', 'sort', 'graduated', 'q'])
  for (const field of Object.values(fields) as Json[]) assert.ok(field.type && field.description)
  assert.ok(bazaar.schema.properties.output.properties.example.properties.response)
  assert.deepEqual(JSON.parse(JSON.stringify(decodePaymentRequiredHeader(response.headers.get('payment-required')!))), challenge)
  assert.ok(response.headers.get('payment-required')!.length <= 8190)
  assert.equal(JSON.stringify(challenge).includes('seller.example'), false)
})

test('POST 402 carries the listing body schema and example', async () => {
  reset('POST')
  const challenge = decode(await POST(new NextRequest(url, { method: 'POST' }), context))
  const { bazaar } = challenge.extensions
  assertValid(bazaar)
  assert.deepEqual(bazaar.info.input, { type: 'http', method: 'POST', bodyType: 'json', body: { address: '0x1' } })
  assert.deepEqual(bazaar.schema.properties.input.properties.body, bodySchema)
  assert.deepEqual(challenge.accepts, decode(build402Response(0.001)).accepts)
})

test('a client that echoes the extensions, as the x402 SDK does, still pays and replays once', async () => {
  reset('POST')
  const { extensions } = decode(await POST(new NextRequest(url, { method: 'POST' }), context))
  const pay = (echo: boolean) => POST(new NextRequest(url, { method: 'POST', headers: { 'content-type': 'application/json',
    'payment-signature': Buffer.from(JSON.stringify({ ...payment, ...(echo ? { extensions } : {}) })).toString('base64') }, body: '{"address":"0x1"}' }), context)
  assert.equal((await pay(true)).status, 200)
  assert.equal((await pay(false)).status, 200)
  assert.equal(state.settled, 1)
  assert.equal(state.proxied, 1)
})

test('listings without inputs or schema still get a valid description', () => {
  const none = bazaarExtension({ ...base, method: 'GET', query_parameters: null })!
  assertValid(none)
  assert.deepEqual(none.info.input, { type: 'http', method: 'GET' })
  const loose = bazaarExtension({ ...post, request_schema: null })!
  assertValid(loose)
  assert.deepEqual(loose.info.input, { type: 'http', method: 'POST', bodyType: 'json', body: { address: '0x1' } })
  assertValid(bazaarExtension({ ...get, query_parameters: [{ name: 'size', type: 'integer', enum: ['1', '2'], required: true, example: '2' }] }))
})

test('undescribable listings and oversized schemas fall back to the plain challenge', () => {
  for (const listing of [
    { ...get, dynamic_path_supported: true, path_parameters: [{ name: 'id', example: '1' }] },
    { ...get, query_parameters: [{ name: 'q', required: true }] },
    { ...get, query_parameters: ['corrupt'] },
    { ...post, example_request: null },
    { ...get, auth_type: 'queryparam', auth_param_name: 'q' },
  ]) assert.equal(bazaarExtension(listing), undefined)
  const large = bazaarExtension({ ...get, query_parameters: Array.from({ length: 20 }, (_, i) => ({ name: `p${i}`, description: 'x'.repeat(500) })) })
  assert.ok(large)
  const plain = build402Response(0.001, url).headers.get('payment-required')
  assert.equal(build402Response(0.001, url, large).headers.get('payment-required'), plain)
})

test('the envelope route challenge is unchanged', async () => {
  reset('POST')
  const response = await envelope(new NextRequest('https://mahshar.xyz/api/proxy', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_id: apiId, buyer_wallet: payer, method: 'POST', body: { address: '0x1' } }) }))
  assert.equal(response.status, 402)
  assert.deepEqual(decode(response), decode(build402Response(0.001, 'https://mahshar.xyz/api/proxy')))
})

// Header bytes recorded from main at 8cabdf1, before a second network existed.
// Both hashes were re-recorded when the description became "API call: $"; nothing else in the header changed.
const ARC_ONLY_HEADERS_SHA256 = '75d92f75427278cfdbbc028b989cba6ebda245c508e158d8e3e5c9beee6c45c5'
// Header bytes recorded from main at 1f95abc, before Polygon existed.
const ARC_BASE_HEADERS_SHA256 = 'a8fab6471f28ad3147514eaa5af31387dc70e0c2f8023997e6f120b7ba2c0d60'
function headers(resource = 'https://mahshar.xyz/api/proxy/x') {
  return [0.001, 0.1, 1.234567].flatMap(price => [undefined, bazaarExtension(get)]
    .map(extension => build402Response(price, resource, extension).headers.get('payment-required')!))
}

test('without Base enabled the 402 header is byte-identical to the Arc-only release', () => {
  try {
    for (const value of [undefined, '', 'eip155:5042', 'base, eip155:1']) {
      if (value === undefined) delete process.env.PAYMENT_NETWORKS
      else process.env.PAYMENT_NETWORKS = value
      assert.equal(createHash('sha256').update(headers().join('\n')).digest('hex'), ARC_ONLY_HEADERS_SHA256, String(value))
    }
  } finally { delete process.env.PAYMENT_NETWORKS }
})

test('with Base enabled both networks are offered, Arc first, and the header stays within the limit', () => {
  try {
    const arcOnly = decode(build402Response(0.001, url, bazaarExtension(get)))
    for (const value of ['eip155:5042,eip155:8453', 'eip155:8453', ' eip155:8453 , eip155:5042 ']) {
      process.env.PAYMENT_NETWORKS = value
      const response = build402Response(0.001, url, bazaarExtension(get))
      const { accepts, ...rest } = decode(response)
      assert.deepEqual(accepts, [...arcOnly.accepts, { ...arcOnly.accepts[0], network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }])
      assert.deepEqual({ ...rest, accepts: arcOnly.accepts }, arcOnly)
      assert.ok(rest.extensions.bazaar)
      assert.ok(response.headers.get('payment-required')!.length <= 8190)
    }
  } finally { delete process.env.PAYMENT_NETWORKS }
})

test('with Arc and Base enabled the 402 header is byte-identical to the release before Polygon', () => {
  try {
    for (const value of ['eip155:5042,eip155:8453', 'eip155:8453', 'eip155:8453,polygon']) {
      process.env.PAYMENT_NETWORKS = value
      assert.equal(createHash('sha256').update(headers().join('\n')).digest('hex'), ARC_BASE_HEADERS_SHA256, value)
    }
  } finally { delete process.env.PAYMENT_NETWORKS }
})

test('with Polygon enabled it is offered last, and only its network and USDC address differ', () => {
  try {
    const arcOnly = decode(build402Response(0.001, url, bazaarExtension(get)))
    const base = { ...arcOnly.accepts[0], network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }
    const polygon = { ...arcOnly.accepts[0], network: 'eip155:137', asset: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' }
    for (const [value, accepts] of [
      ['eip155:5042,eip155:8453,eip155:137', [arcOnly.accepts[0], base, polygon]],
      ['eip155:137,eip155:8453', [arcOnly.accepts[0], base, polygon]],
      ['eip155:137', [arcOnly.accepts[0], polygon]],
    ] as const) {
      process.env.PAYMENT_NETWORKS = value
      assert.deepEqual(decode(build402Response(0.001, url, bazaarExtension(get))), { ...arcOnly, accepts }, value)
    }
  } finally { delete process.env.PAYMENT_NETWORKS }
})

test('the 402 header stays within the limit for one, two and three networks', () => {
  const extension = bazaarExtension(get)
  // Fits next to two networks but not three, so the schema is dropped and payment still works.
  const nearLimit = bazaarExtension({ ...get, query_parameters: Array.from({ length: 8 }, (_, i) => ({ name: `p${i}`, description: 'x'.repeat(i ? 500 : 300) })) })
  try {
    for (const [value, count, bytes, keepsLargeSchema] of [
      ['eip155:5042', 1, 2840, true],
      ['eip155:5042,eip155:8453', 2, 3252, true],
      ['eip155:5042,eip155:8453,eip155:137', 3, 3668, false],
    ] as const) {
      process.env.PAYMENT_NETWORKS = value
      const response = build402Response(0.001, url, extension)
      assert.ok(decode(response).extensions.bazaar)
      assert.equal(response.headers.get('payment-required')!.length, bytes, value)
      const large = build402Response(0.001, url, nearLimit)
      assert.ok(large.headers.get('payment-required')!.length <= 8190, value)
      assert.equal(decode(large).accepts.length, count)
      assert.equal(Boolean(decode(large).extensions.bazaar), keepsLargeSchema, value)
    }
  } finally { delete process.env.PAYMENT_NETWORKS }
})

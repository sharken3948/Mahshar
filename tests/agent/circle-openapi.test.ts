import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { buildCircleOpenApi, buyerAmount, CIRCLE_SHOWCASE_IDS, CIRCLE_SHOWCASE_MAX, pickShowcaseListing, type ShowcaseListing } from '../../src/lib/marketplace/circle-openapi'
import { createDiscoveryClient } from '../../src/lib/mcp/discovery-client'

type Json = any
const spec: Json = JSON.parse(readFileSync('public/openapi.json', 'utf8'))
const snapshot: ShowcaseListing[] = JSON.parse(readFileSync('tests/agent/circle-showcase.fixture.json', 'utf8'))
const operations = Object.entries(spec.paths as Json).flatMap(([path, item]) =>
  Object.entries(item as Json).map(([method, operation]) => ({ path, method, operation: operation as Json })))
const paid = operations.filter(({ path }) => path !== '/api/agent/discover')
const resolve = (value: Json): Json => value?.$ref
  ? resolve(value.$ref.slice(2).split('/').reduce((node: Json, key: string) => node?.[key], spec)) : value

function assertDescribed(schema: Json, at: string) {
  for (const [name, field] of Object.entries(schema.properties ?? {}) as [string, Json][]) {
    assert.ok(field.description?.trim(), `${at}.${name} needs a description`)
    assertDescribed(field, `${at}.${name}`)
  }
  if (schema.items) assertDescribed(schema.items, `${at}[]`)
}

test('served spec has the OpenAPI 3.1.0 structure and resolvable references', () => {
  assert.equal(spec.openapi, '3.1.0')
  assert.ok(spec.info.title && spec.info.version)
  assert.deepEqual(spec.servers, [{ url: 'https://mahshar.xyz' }])
  const ids = operations.map(({ operation }) => operation.operationId)
  assert.equal(new Set(ids).size, ids.length)
  for (const [, ref] of JSON.stringify(spec).matchAll(/"\$ref":"([^"]+)"/g)) {
    assert.match(ref, /^#\//)
    assert.ok(resolve({ $ref: ref }), ref)
  }
  for (const { path, method, operation } of operations) {
    assert.match(path, /^\/api\/(agent\/discover|proxy\/[\da-f-]{36})$/, 'only discovery and literal listing paths')
    assert.ok(['get', 'post'].includes(method))
    for (const [status, response] of Object.entries(operation.responses)) {
      assert.match(status, /^[1-5]\d\d$/)
      assert.ok(resolve(response).description)
    }
    for (const parameter of operation.parameters ?? []) assert.ok(parameter.name && parameter.in === 'query' && parameter.schema)
  }
})

test('agent guidance, contact and documentation are present and concise', () => {
  const guidance = spec.info['x-guidance']
  assert.ok(guidance.length < 3000, 'about 4 characters per token keeps this well under 1000 tokens')
  for (const url of ['https://mahshar.xyz/api/agent/discover', 'https://mahshar.xyz/api/openapi']) assert.ok(guidance.includes(url))
  assert.equal(spec.info.contact.email, 'support@mahshar.xyz')
  assert.equal(spec.externalDocs.url, 'https://mahshar.xyz/llms.txt')
})

test('llms.txt exists, stays short and points to the spec, catalog and support', () => {
  const guide = readFileSync('public/llms.txt', 'utf8')
  assert.equal(spec.externalDocs.url, 'https://mahshar.xyz/llms.txt')
  for (const text of ['https://mahshar.xyz/openapi.json', 'https://mahshar.xyz/api/openapi', 'https://mahshar.xyz/api/agent/discover',
    'https://mahshar.xyz/api/proxy/{api_id}', '10% platform fee', 'PAYMENT-REQUIRED', 'Payment-Signature', 'Circle Gateway', 'support@mahshar.xyz',
    'marketplace on Arc', 'Arc (eip155:5042), Base (eip155:8453) or Polygon (eip155:137)', '13 to 19 minutes']) assert.ok(guide.includes(text), text)
  assert.ok(guide.trimEnd().split('\n').length < 40)
  assert.doesNotMatch(guide, /\u2014/)
})

test('description and guidance explain the marketplace, discovery, proxy calls and the fee', () => {
  for (const text of [spec.info.description, spec.info['x-guidance']]) {
    for (const phrase of ['marketplace on Arc', '700+ services', '/api/agent/discover', '/api/proxy/{api_id}', 'listed price plus a 10% platform fee', 'USDC', 'x402', 'Base or Polygon']) assert.ok(text.includes(phrase), phrase)
  }
})

test('discovery is a free operation with the described parameters the route accepts', () => {
  const discover = spec.paths['/api/agent/discover'].get
  assert.equal('x-payment-info' in discover, false)
  assert.equal('402' in discover.responses, false)
  assert.deepEqual(discover.parameters.map((parameter: Json) => parameter.name), ['limit', 'offset'])
  for (const parameter of discover.parameters) assert.ok(parameter.description?.trim() && parameter.schema.type)
  assertDescribed(resolve(discover.responses['200'].content['application/json'].schema), 'Catalog')
  const route = readFileSync('src/app/api/agent/discover/route.ts', 'utf8')
  assert.match(route, /get\('limit'\) \?\? 50/)
  assert.match(route, /get\('offset'\) \?\? 0/)
  assert.match(route, /requestedLimit < 1 \|\| requestedLimit > 100/)
  assert.match(route, /requestedOffset < 0 \|\| requestedOffset > 10000/)
})

test('spec lists exactly the allowlisted listings', () => {
  assert.ok(CIRCLE_SHOWCASE_IDS.length >= 1 && CIRCLE_SHOWCASE_IDS.length <= CIRCLE_SHOWCASE_MAX)
  assert.deepEqual(paid.map(({ path }) => path), CIRCLE_SHOWCASE_IDS.map(id => `/api/proxy/${id}`))
  assert.ok(!CIRCLE_SHOWCASE_IDS.some(id => id.startsWith('f4b45a92')), 'GPU Price API must never be listed')
})

test('every paid operation declares price, protocol, described inputs, 200 and 402', () => {
  for (const { path, operation } of paid) {
    const listing = snapshot.find(({ id }) => path.endsWith(id))!
    assert.deepEqual(operation['x-payment-info'], {
      price: { mode: 'fixed', currency: 'USDC', amount: buyerAmount(listing.price_per_call_usdc) },
      protocols: [{ x402: {} }],
    })
    const body = operation.requestBody?.content['application/json'].schema
    assert.ok(operation.parameters?.length || Object.keys(body?.properties ?? {}).length, `${path} needs a request schema`)
    for (const parameter of operation.parameters ?? []) assert.ok(parameter.description?.trim() && parameter.schema.type, parameter.name)
    if (body) assertDescribed(body, path)
    assert.ok(resolve(operation.responses['200']).content['application/json'].schema)
    assert.ok(resolve(operation.responses['402']).headers['PAYMENT-REQUIRED'])
  }
})

test('buyer amount is the listed price plus 10 percent in six decimals', () => {
  assert.equal(buyerAmount(0.001), '0.001100')
  assert.equal(buyerAmount(0.1), '0.110000')
})

test('served file matches the generator output for the discovery snapshot', () => {
  assert.deepEqual(spec, buildCircleOpenApi(snapshot))
})

test('builder refuses listings that would weaken the showcase', () => {
  const [good] = snapshot
  const query = good.request.query_parameters
  const cases: [RegExp, Partial<ShowcaseListing>][] = [
    [/has_failures/, { success_rate: 0.99 }],
    [/has_failures/, { total_calls: 0, success_rate: null }],
    [/unsupported_method/, { proxy_style: 'envelope' }],
    [/no_request_schema/, { request: { ...good.request, query_parameters: [] } }],
    [/undescribed_field/, { request: { ...good.request, query_parameters: [{ ...query[0], description: ' ' }] } }],
    [/undescribed_field/, { method: 'POST', request: { query_parameters: [], body: { required: true, schema: { type: 'object', properties: { address: { type: 'string' } } } } } }],
  ]
  for (const [error, change] of cases) assert.throws(() => buildCircleOpenApi([{ ...good, ...change }]), error)
  assert.throws(() => buildCircleOpenApi([]), /circle_showcase_size/)
  assert.throws(() => buildCircleOpenApi(Array(CIRCLE_SHOWCASE_MAX + 1).fill(good)), /circle_showcase_size/)
})

// Offline runs cannot see a seller's later price change. Run before each release:
// CIRCLE_OPENAPI_LIVE=1 node --import tsx tests/agent/circle-openapi.test.ts
test('live discovery and unpaid 402 challenges still match the served file', { skip: process.env.CIRCLE_OPENAPI_LIVE !== '1' }, async () => {
  const discovery = createDiscoveryClient({ origin: 'https://mahshar.xyz' })
  const live = await Promise.all(CIRCLE_SHOWCASE_IDS.map(async id => {
    const listing = await discovery.find(id)
    assert.ok(listing, `${id} is no longer in public discovery`)
    return pickShowcaseListing(listing)
  }))
  assert.deepEqual(spec, buildCircleOpenApi(live))
  for (const { path, method, operation } of paid) {
    const response = await fetch(`https://mahshar.xyz${path}`, { method: method.toUpperCase() })
    assert.equal(response.status, 402)
    const challenge = JSON.parse(Buffer.from(response.headers.get('payment-required')!, 'base64').toString())
    assert.ok(challenge.accepts.length)
    assert.equal(challenge.accepts[0].network, 'eip155:5042')
    for (const accepted of challenge.accepts) {
      assert.equal((Number(accepted.amount) / 1_000_000).toFixed(6), operation['x-payment-info'].price.amount)
    }
  }
})

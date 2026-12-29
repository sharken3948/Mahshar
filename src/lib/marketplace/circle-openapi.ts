import { marketplacePriceAmounts, USDC_ATOMIC_SCALE } from '../payments/marketplace-price'

/**
 * Paid example listings in the Circle-facing spec at /openapi.json (max 6).
 * To add one: append its full id, run `npx tsx scripts/build-circle-openapi.mts`,
 * then review and commit the regenerated files.
 */
export const CIRCLE_SHOWCASE_IDS: readonly string[] = [
  '591e7135-d93e-4068-985d-05ecc02d2399', // Anewone Token Data
]
export const CIRCLE_SHOWCASE_MAX = 6

const ORIGIN = 'https://mahshar.xyz'

type Parameter = {
  name: string
  description?: string
  required?: boolean
  type?: 'string' | 'integer' | 'number' | 'boolean'
  example?: string | number | boolean
  enum?: string[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
}
type JsonSchema = { description?: string; properties?: Record<string, JsonSchema>; items?: JsonSchema; [key: string]: unknown }

/** The subset of a public /api/agent/discover entry that the spec is built from. */
export type ShowcaseListing = {
  id: string
  name: string
  description: string
  method: string
  price_per_call_usdc: number
  proxy_style: string
  total_calls: number
  success_rate: number | null
  request: { body: { required: boolean; schema: unknown }; query_parameters: Parameter[] }
}

export function pickShowcaseListing(listing: ShowcaseListing): ShowcaseListing {
  const { id, name, description, method, price_per_call_usdc, proxy_style, total_calls, success_rate, request } = listing
  return { id, name, description, method, price_per_call_usdc, proxy_style, total_calls, success_rate,
    request: { body: { required: request.body.required, schema: request.body.schema }, query_parameters: request.query_parameters } }
}

/** What the buyer pays, from the same calculation as the live 402 challenge. */
export function buyerAmount(listedPriceUsdc: number) {
  return (marketplacePriceAmounts(listedPriceUsdc).buyerAtomic / USDC_ATOMIC_SCALE).toFixed(6)
}

function fieldsDescribed(schema: JsonSchema): boolean {
  return Object.values(schema.properties ?? {}).every(field => Boolean(field.description?.trim()) && fieldsDescribed(field)) &&
    (!schema.items || fieldsDescribed(schema.items))
}

function typedExample({ example, type }: Parameter) {
  if (typeof example !== 'string') return example
  if (type === 'integer' || type === 'number') return Number(example)
  return type === 'boolean' ? example === 'true' : example
}

function operation(listing: ShowcaseListing) {
  const { id, request: { body, query_parameters: query } } = listing
  const reject = (reason: string): never => { throw new Error(`circle_showcase_${reason}:${id}`) }
  if (listing.proxy_style !== 'path' || !['GET', 'POST'].includes(listing.method)) reject('unsupported_method')
  if (listing.total_calls < 1 || listing.success_rate !== 1) reject('has_failures')
  const bodySchema = listing.method === 'POST' ? body.schema as JsonSchema | null : null
  if (!query.length && !Object.keys(bodySchema?.properties ?? {}).length) reject('no_request_schema')
  if (query.some(parameter => !parameter.type || !parameter.description?.trim()) || (bodySchema && !fieldsDescribed(bodySchema))) reject('undescribed_field')

  return {
    operationId: `call_${id.slice(0, 8)}`,
    summary: listing.name,
    description: listing.description,
    'x-payment-info': {
      price: { mode: 'fixed', currency: 'USDC', amount: buyerAmount(listing.price_per_call_usdc) },
      protocols: [{ x402: {} }],
    },
    ...(query.length ? {
      parameters: query.map(parameter => {
        const { name, description, required = false, type, enum: values, minimum, maximum, minLength, maxLength } = parameter
        return { name, in: 'query', required, description,
          schema: { type, enum: values, minimum, maximum, minLength, maxLength }, example: typedExample(parameter) }
      }),
    } : {}),
    ...(bodySchema ? { requestBody: { required: body.required, content: { 'application/json': { schema: bodySchema } } } } : {}),
    responses: {
      '200': { $ref: '#/components/responses/PaidResult' },
      '400': { description: 'Undeclared or invalid input. Nothing was charged.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      '402': { $ref: '#/components/responses/PaymentRequired' },
      '409': { description: 'This payment was already used. Inspect delivery_state and do not authorize a second payment.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      '429': { description: 'Rate limit exceeded. Wait for the Retry-After header before retrying.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  }
}

const DESCRIPTION = `Mahshar is a pay-per-call API marketplace on Arc. Agents discover 700+ services through GET /api/agent/discover and call any of them through /api/proxy/{api_id}, paying the listed price plus a 10% platform fee in USDC over x402 on Arc, Base or Polygon. This document describes free discovery and a tested example of a paid call.`

const GUIDANCE = `Mahshar is a pay-per-call API marketplace on Arc. It gives agents one place to find and call 700+ services, paying in USDC over x402 on Arc (eip155:5042), Base (eip155:8453) or Polygon (eip155:137). No account, subscription or seller API key is needed.

When to use it: call Mahshar when you need live data or a tool and want to pay for one request at a time.

1. Discover, free: GET ${ORIGIN}/api/agent/discover returns the catalog in pages. Each entry has a description, listed price, call statistics, HTTP method, accepted inputs and the proxy_url to call.
2. Call, paid: use the entry's method on ${ORIGIN}/api/proxy/{api_id} and send only its declared inputs. You pay the listed price plus a 10% platform fee. For example, a 0.001 USDC listing costs 0.0011 USDC. The paid operation in this document is a concrete example; every other service works the same way with its own price and inputs.

How to pay: send the request without payment first. You get a 402 with a base64 PAYMENT-REQUIRED header containing the exact amount for each network. Choose Arc, Base or Polygon, sign that payment and repeat the identical request with a Payment-Signature header. You need USDC deposited in Circle Gateway on the network you choose; a plain wallet balance is not enough. A Base deposit takes about 13 to 19 minutes to be credited. Polygon deposits are usually credited within a minute.

What you get: a JSON object whose response field holds the API result, plus delivery details and a purchase_access_token for fetching the stored result again.

The general API, including payment recovery, is described at ${ORIGIN}/api/openapi.`

/** Free catalog endpoint. Limits mirror src/app/api/agent/discover/route.ts. */
const DISCOVER_OPERATION = {
  operationId: 'discoverApis',
  summary: 'Discover services on Mahshar (free)',
  description: 'Returns active marketplace listings, newest first, with the price, inputs and URL needed to call each one. No payment is required.',
  parameters: [
    { name: 'limit', in: 'query', required: false, description: 'How many listings to return, 1 to 100 (default 50).', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 }, example: 50 },
    { name: 'offset', in: 'query', required: false, description: 'How many listings to skip, 0 to 10000 (default 0). Use pagination.next_offset from the previous page.', schema: { type: 'integer', minimum: 0, maximum: 10000, default: 0 }, example: 0 },
  ],
  responses: {
    '200': { description: 'One page of the catalog.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Catalog' } } } },
    '400': { description: 'limit or offset is out of range.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    '429': { description: 'Rate limit exceeded. Wait for the Retry-After header before retrying.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  },
}

const CATALOG_SCHEMA = {
  type: 'object',
  required: ['apis', 'pagination'],
  properties: {
    apis: {
      type: 'array',
      description: 'Listings on this page.',
      items: {
        type: 'object',
        required: ['id', 'name', 'description', 'category', 'price_per_call_usdc', 'method', 'proxy_url', 'request'],
        properties: {
          id: { type: 'string', format: 'uuid', description: 'Listing id, used as api_id in the proxy URL.' },
          name: { type: 'string', description: 'Service name.' },
          description: { type: 'string', description: 'What the service returns.' },
          category: { type: 'string', description: 'Marketplace category.' },
          price_per_call_usdc: { type: 'number', description: 'Listed price in USDC, before the 10% platform fee.' },
          method: { type: 'string', description: 'HTTP method of the service.' },
          total_calls: { type: 'integer', description: 'Number of recorded calls.' },
          success_rate: { type: ['number', 'null'], description: 'Share of successful calls from 0 to 1, or null without calls.' },
          proxy_url: { type: 'string', format: 'uri', description: 'URL to call for this service.' },
          request: { type: 'object', description: 'Accepted inputs: query_parameters, body schema and an example.' },
        },
      },
    },
    pagination: {
      type: 'object',
      description: 'Position in the catalog.',
      required: ['limit', 'offset', 'returned', 'next_offset'],
      properties: {
        limit: { type: 'integer', description: 'Requested page size.' },
        offset: { type: 'integer', description: 'Requested starting position.' },
        returned: { type: 'integer', description: 'Listings on this page.' },
        next_offset: { type: ['integer', 'null'], description: 'Offset of the next page, or null on the last page.' },
      },
    },
  },
}

export function buildCircleOpenApi(listings: ShowcaseListing[]) {
  if (!listings.length || listings.length > CIRCLE_SHOWCASE_MAX) throw new Error('circle_showcase_size')
  const document = {
    openapi: '3.1.0',
    info: {
      title: 'Mahshar API Marketplace',
      version: '1.0.0',
      description: DESCRIPTION,
      contact: { name: 'Mahshar Support', email: 'support@mahshar.xyz' },
      'x-guidance': GUIDANCE,
    },
    externalDocs: { description: 'Mahshar guide for agents', url: `${ORIGIN}/llms.txt` },
    servers: [{ url: ORIGIN }],
    paths: {
      '/api/agent/discover': { get: DISCOVER_OPERATION },
      ...Object.fromEntries(listings.map(listing => [`/api/proxy/${listing.id}`, { [listing.method.toLowerCase()]: operation(listing) }])),
    },
    components: {
      schemas: {
        Catalog: CATALOG_SCHEMA,
        PaidResult: {
          type: 'object',
          required: ['response', 'latency_ms', 'payment', 'delivery_state', 'retryable', 'attemptId', 'purchase_access_token'],
          properties: {
            response: { description: 'The API result: a JSON value or text string.' },
            latency_ms: { type: 'number', description: 'How long the API took to answer, in milliseconds.' },
            payment: { type: 'string', const: 'ACCOUNTING_COMPLETE', description: 'Confirms that the payment was recorded.' },
            delivery_state: { type: 'string', enum: ['SUCCEEDED', 'FAILED_RETRYABLE', 'FAILED_FINAL', 'UNKNOWN'], description: 'Whether the API result was delivered.' },
            retryable: { type: 'boolean', description: 'True only when the same signed request can safely be sent again.' },
            attemptId: { type: 'string', description: 'Identifier of this payment attempt.' },
            purchase_access_token: { type: 'string', description: 'Private token for retrieving the stored result of this purchase.' },
          },
        },
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: { type: 'string', description: 'Machine-readable error code.' },
            message: { type: 'string', description: 'Human-readable explanation.' },
            delivery_state: { type: 'string', description: 'Delivery status when a payment is involved.' },
            retryable: { type: 'boolean', description: 'Whether the same signed request can safely be sent again.' },
          },
        },
      },
      responses: {
        PaidResult: {
          description: 'Payment settled and the API result returned.',
          headers: { 'PAYMENT-RESPONSE': { required: true, description: 'Base64-encoded x402 v2 settlement result.', schema: { type: 'string' } } },
          content: { 'application/json': { schema: { $ref: '#/components/schemas/PaidResult' } } },
        },
        PaymentRequired: {
          description: 'Payment required. The body is an empty object; the payment terms are in the PAYMENT-REQUIRED header.',
          headers: { 'PAYMENT-REQUIRED': { required: true, description: 'Base64-encoded x402 v2 JSON with the accepts array: network, asset, amount and recipient.', schema: { type: 'string' } } },
          content: { 'application/json': { schema: { type: 'object', maxProperties: 0 } } },
        },
      },
    },
  }
  // Drop undefined schema keywords so the result equals its serialized form.
  return JSON.parse(JSON.stringify(document)) as typeof document
}

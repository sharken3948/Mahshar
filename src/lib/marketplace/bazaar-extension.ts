import { declaredParameters, type DeclaredParameter } from './proxy-target'
import { validateListingRequestContract, type ListingRequestContract } from './request-contract'

/**
 * x402 v2 `bazaar` extension: the listing's input and output schema inside the 402.
 * https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md
 */
export type BazaarExtension = { info: Record<string, unknown>; schema: Record<string, unknown> }

const typed = (value: string, type: DeclaredParameter['type']) =>
  type === 'integer' || type === 'number' ? Number(value) : type === 'boolean' ? value === 'true' : value

// `pattern` is left out: Mahshar patterns are not JSON Schema regular expressions.
function parameterSchema({ type = 'string', description, enum: values, minLength, maxLength, minimum, maximum }: DeclaredParameter) {
  return { type, description, enum: values?.map(value => typed(value, type)), minLength, maxLength, minimum, maximum }
}

/** The JSON wrapper returned by /api/proxy/{api_id} after payment. */
const PAID_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    response: { description: 'The API result: a JSON value or text string.' },
    latency_ms: { type: 'number' },
    payment: { type: 'string' },
    delivery_state: { type: 'string', enum: ['SUCCEEDED', 'FAILED_RETRYABLE', 'FAILED_FINAL', 'UNKNOWN'] },
    retryable: { type: 'boolean' },
    attemptId: { type: 'string' },
    purchase_access_token: { type: 'string' },
  },
}

/**
 * Describes a path-proxy call from public listing metadata only. Returns undefined
 * when the contract cannot be described: optional metadata must never block a 402.
 */
export function bazaarExtension(listing: ListingRequestContract): BazaarExtension | undefined {
  try {
    const contract = validateListingRequestContract(listing)
    if (!contract.ok || listing.dynamic_path_supported === true || !['GET', 'POST'].includes(contract.method)) return undefined
    const { method, example } = contract
    const parameters = declaredParameters(listing.query_parameters)
    const required = parameters.filter(parameter => parameter.required).map(parameter => parameter.name)
    const queryParams = Object.fromEntries(parameters.flatMap(({ name, type }) =>
      example.query[name] === undefined ? [] : [[name, typed(example.query[name], type)]]))
    const post = method === 'POST'
    // A body schema with no example cannot produce an `info` that validates.
    if (post && listing.request_schema && example.body === null) return undefined

    const extension = {
      info: {
        input: { type: 'http', method, ...(parameters.length ? { queryParams } : {}), ...(post ? { bodyType: 'json', body: example.body ?? {} } : {}) },
        output: { type: 'json' },
      },
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          input: {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'http' },
              method: { type: 'string', enum: [method] },
              ...(parameters.length ? { queryParams: {
                type: 'object',
                properties: Object.fromEntries(parameters.map(parameter => [parameter.name, parameterSchema(parameter)])),
                ...(required.length ? { required } : {}),
                additionalProperties: false,
              } } : {}),
              ...(post ? { bodyType: { type: 'string', enum: ['json'] }, body: listing.request_schema ?? {} } : {}),
            },
            required: ['type', 'method', ...(required.length ? ['queryParams'] : []), ...(post ? ['bodyType', 'body'] : [])],
            additionalProperties: false,
          },
          output: { type: 'object', properties: { type: { type: 'string', const: 'json' }, example: PAID_RESULT_SCHEMA }, required: ['type'] },
        },
        required: ['input'],
      },
    }
    return JSON.parse(JSON.stringify(extension)) as BazaarExtension
  } catch { return undefined }
}

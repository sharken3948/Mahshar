export const MAX_LISTING_DISCOVERY_BYTES = 40_000
export const LISTING_DISCOVERY_OVERHEAD_BYTES = 1_800
export const MAX_LISTING_PATCH_BODY_BYTES = 64 * 1024
export const LISTING_FIELD_LIMITS = [
  ['name', 'Name', 200],
  ['description', 'Description', 10_000],
  ['category', 'Category', 80],
  ['endpoint_url', 'Endpoint URL', 2_048],
  ['example_request', 'Example request', 7_000],
  ['example_response', 'Example response', 16_000],
  ['response_schema', 'Response schema', 8_000],
] as const

type ListingFields = Record<string, unknown>

function fieldLength(value: unknown) {
  if (value == null) return 0
  return (typeof value === 'string' ? value : JSON.stringify(value)).length
}

// Discovery returns examples as parsed JSON when possible, so measure them the same way.
function serializedBytes(value: unknown, example = false) {
  if (value == null || value === '') return 0
  if (example && typeof value === 'string') {
    try { value = JSON.parse(value) } catch { /* Shown as plain text. */ }
  }
  return Buffer.byteLength(JSON.stringify(value))
}

/** Estimated size of one discovery entry, which repeats the response example twice and the request example five times. */
export function listingDiscoveryBytes(listing: ListingFields) {
  return LISTING_DISCOVERY_OVERHEAD_BYTES
    + serializedBytes(listing.name) + serializedBytes(listing.description)
    + 2 * serializedBytes(listing.example_response, true) + 5 * serializedBytes(listing.example_request, true)
    + serializedBytes(listing.request_schema) + serializedBytes(listing.response_schema)
    + serializedBytes(listing.path_parameters) + serializedBytes(listing.query_parameters)
}

/** Refuses only growth past a limit, so a listing that is already oversized stays editable. */
export function listingSizeError(next: ListingFields, current: ListingFields = {}) {
  for (const [field, label, limit] of LISTING_FIELD_LIMITS) {
    const length = fieldLength(next[field])
    if (length > limit && length > fieldLength(current[field])) {
      return { status: 400, field, error: `${label} is too long. The limit is ${limit.toLocaleString('en-US')} characters.` }
    }
  }
  // Once a listing is over the total, a rename alone never counts as growth.
  const currentTotal = listingDiscoveryBytes(current)
  const counted = currentTotal > MAX_LISTING_DISCOVERY_BYTES ? { ...next, name: current.name } : next
  if (listingDiscoveryBytes(counted) > Math.max(MAX_LISTING_DISCOVERY_BYTES, currentTotal)) {
    return { status: 413, field: 'listing', error: `This listing is too large. The total limit is ${MAX_LISTING_DISCOVERY_BYTES.toLocaleString('en-US')} bytes. Shorten the examples, description, schemas or parameters.` }
  }
  return null
}

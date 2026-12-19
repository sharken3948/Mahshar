import 'server-only'

export const DASHBOARD_LISTING_PAGE_SIZE = 100
export const DASHBOARD_CALL_GROUP_PAGE_SIZE = 100
export const DASHBOARD_RECENT_CALLS_PER_API = 20
export const DASHBOARD_API_STATS_PAGE_SIZE = 100

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function boundedPage(value: string | null, fallback = 1, maximum = 1000) {
  const parsed = Number(value ?? fallback)
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, maximum) : fallback
}

export function boundedLimit(value: string | null, fallback: number, maximum: number) {
  const parsed = Number(value ?? fallback)
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, maximum) : fallback
}

/**
 * Parse an explicit per-API selection without ever turning a malformed or
 * oversized client value into an inventory read. Repeated and comma-separated
 * values are accepted so callers can use URLSearchParams.append or a compact
 * hand-built URL.
 */
export function requestedApiIds(values: readonly string[]) {
  const ids = values
    .flatMap(value => value.split(','))
    .map(value => value.trim().toLowerCase())
    .filter(Boolean)
  const unique = [...new Set(ids)]
  if (unique.length > DASHBOARD_API_STATS_PAGE_SIZE || unique.some(value => !UUID_PATTERN.test(value))) return null
  return unique
}

export type SellerCallCursor = { lastCalled: string; apiId: string }

export function encodeSellerCallCursor(cursor: SellerCallCursor) {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

export function decodeSellerCallCursor(value: string | null): SellerCallCursor | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>
    if (typeof parsed.lastCalled !== 'string' || Number.isNaN(Date.parse(parsed.lastCalled))) return null
    if (typeof parsed.apiId !== 'string' || !UUID_PATTERN.test(parsed.apiId)) return null
    return { lastCalled: new Date(parsed.lastCalled).toISOString(), apiId: parsed.apiId.toLowerCase() }
  } catch {
    return null
  }
}



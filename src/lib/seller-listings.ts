/** Shared paging contract for the seller's "My Listed APIs" table. */
export const SELLER_LISTING_PAGE_SIZES = [25, 50, 100, 200] as const
export const DEFAULT_SELLER_LISTING_PAGE_SIZE = 50
export const MAX_SELLER_LISTING_PAGE_SIZE = 200
export const MAX_SELLER_LISTING_SEARCH_LENGTH = 100
/** The per-API statistics routes accept at most 100 API IDs per request. */
const STATISTICS_CHUNK = 100

export type SellerListingStatus = 'all' | 'active' | 'inactive'
export type SellerListingQuery = { page: number; pageSize: number; search: string; status: SellerListingStatus }
export type SellerListingsPage<T> = { listings: T[]; page: number; limit: number; total: number; page_count: number }
export type SellerListingStatistics = { calls: number | null; total: number; successRate: number | null }
type Fetcher = (path: string) => Promise<Response>

export const DEFAULT_SELLER_LISTING_QUERY: SellerListingQuery = {
  page: 1, pageSize: DEFAULT_SELLER_LISTING_PAGE_SIZE, search: '', status: 'all',
}

export function sellerListingStatus(value: string | null): SellerListingStatus | null {
  if (value === null || value === '' || value === 'all') return 'all'
  return value === 'active' || value === 'inactive' ? value : null
}

/** Treat LIKE wildcards typed by the seller as literal characters. */
export function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, character => `\\${character}`)
}

export function pageCount(total: number, pageSize: number) {
  return Math.max(1, Math.ceil(total / pageSize))
}

export function clampPage(page: number, total: number, pageSize: number) {
  return Math.min(Math.max(1, page), pageCount(total, pageSize))
}

/** 1-based inclusive row positions; an empty result is 0 to 0. */
export function pageRange(page: number, pageSize: number, total: number) {
  if (total === 0) return { from: 0, to: 0 }
  return { from: (page - 1) * pageSize + 1, to: Math.min(page * pageSize, total) }
}

/** Up to five page numbers centred on the current page. */
export function visiblePages(page: number, pages: number, width = 5) {
  const start = Math.max(1, Math.min(page - Math.floor(width / 2), pages - width + 1))
  return Array.from({ length: Math.min(width, pages) }, (_, index) => start + index)
}

/** Keep the first visible row on screen when the page size changes. */
export function resizedPage(page: number, pageSize: number, nextPageSize: number) {
  return Math.floor(((page - 1) * pageSize) / nextPageSize) + 1
}

export async function fetchSellerListings<T>(request: Fetcher, wallet: string, query: SellerListingQuery) {
  const params = new URLSearchParams({ seller_wallet: wallet, page: String(query.page), limit: String(query.pageSize) })
  if (query.search.trim()) params.set('q', query.search.trim())
  if (query.status !== 'all') params.set('status', query.status)
  const response = await request(`/api/seller/listings?${params.toString()}`)
  if (!response.ok) throw new Error('Your listings could not be loaded.')
  const result = await response.json() as SellerListingsPage<T>
  if (!Array.isArray(result.listings) || !Number.isInteger(result.total)) throw new Error('Your listings could not be loaded.')
  return result
}

/** Calls, buyer payments and success rate for exactly the listings on screen. */
export async function fetchSellerListingStatistics(request: Fetcher, wallet: string, apiIds: readonly string[]) {
  const statistics = new Map<string, SellerListingStatistics>(
    apiIds.map(id => [id, { calls: null, total: 0, successRate: null }]))
  const chunks = Array.from({ length: Math.ceil(apiIds.length / STATISTICS_CHUNK) }, (_, index) =>
    apiIds.slice(index * STATISTICS_CHUNK, (index + 1) * STATISTICS_CHUNK))
  await Promise.all(chunks.map(async ids => {
    const params = new URLSearchParams({ seller_wallet: wallet, recent: '1', api_ids: ids.join(',') })
    const [earnings, activity] = await Promise.all([
      request(`/api/seller/earnings-by-api?${params.toString()}`),
      request(`/api/seller/calls?${params.toString()}`),
    ])
    if (!earnings.ok || !activity.ok) throw new Error('Statistics for these listings could not be loaded.')
    const { earnings_by_api } = await earnings.json() as { earnings_by_api: Array<{ api_id: string; total: number; calls: number }> }
    const { groups } = await activity.json() as { groups: Array<{ api_id: string; successRate: number }> }
    for (const entry of earnings_by_api) {
      const current = statistics.get(entry.api_id)
      if (current) { current.calls = entry.calls; current.total = entry.total }
    }
    for (const group of groups) {
      const current = statistics.get(group.api_id)
      if (current) current.successRate = group.successRate
    }
  }))
  return statistics
}

import type { createServiceClient } from '@/lib/supabase/server'

/**
 * Soft-deleted listings keep their row so purchases, settlements, earnings and
 * buyers' saved responses still resolve. They always have is_active = false and
 * can never be activated again, so reads that require is_active = true already
 * exclude them. Only reads that also show inactive listings need notDeleted().
 */
type Database = ReturnType<typeof createServiceClient>
type QueryError = { code?: string; message?: string }

const UNDEFINED_COLUMN = '42703'
export const FOREIGN_KEY_VIOLATION = '23503'
const HISTORY_TABLES = ['api_calls', 'purchases', 'x402_settlement_attempts'] as const

export function isDeletedListing(listing: Record<string, unknown>) {
  return listing.deleted_at !== undefined && listing.deleted_at !== null
}

/** Rows read with select('*') carry the key only when the column exists. */
export function softDeleteAvailable(listing: Record<string, unknown>) {
  return 'deleted_at' in listing
}

/**
 * Runs a listing read without deleted rows. Before the deleted_at migration no
 * listing can be deleted, so the same read without the filter is equivalent.
 * Do not use head: true here: a HEAD error has no body, so its code is lost.
 */
export async function notDeleted<R extends { error: QueryError | null }>(
  read: (hideDeleted: boolean) => PromiseLike<R>,
): Promise<R> {
  const result = await read(true)
  return result.error?.code === UNDEFINED_COLUMN ? await read(false) : result
}

/** Number of deleted listings a seller has, or null when it cannot be read. */
export async function deletedListingCount(db: Database, sellerWallet: string): Promise<number | null> {
  const { count, error } = await db.from('api_listings').select('id', { count: 'exact' })
    .ilike('seller_wallet', sellerWallet).not('deleted_at', 'is', null).limit(1)
  if (error) return error.code === UNDEFINED_COLUMN ? 0 : null
  return count
}

/** Whether calls, purchases or settlements reference the listing; an error is not "no history". */
export async function listingHistory(db: Database, id: string): Promise<{ exists: boolean; error: QueryError | null }> {
  const results = await Promise.all(HISTORY_TABLES.map(table => db.from(table).select('id').eq('api_id', id).limit(1)))
  return {
    exists: results.some(result => (result.data?.length ?? 0) > 0),
    error: results.find(result => result.error)?.error ?? null,
  }
}

'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiListing } from '@/types'
import { useVisibilityRefresh } from '@/hooks/useVisibilityRefresh'
import { DEFAULT_SELLER_LISTING_QUERY, fetchSellerListings, fetchSellerListingStatistics, type SellerListingQuery, type SellerListingsPage, type SellerListingStatistics } from '@/lib/seller-listings'

export function useSellerListings({ wallet, enabled, request }: {
  wallet: string | null
  enabled: boolean
  request: (wallet: string, path: string) => Promise<Response>
}) {
  const [query, setQuery] = useState<SellerListingQuery>(DEFAULT_SELLER_LISTING_QUERY)
  const [data, setData] = useState<SellerListingsPage<ApiListing> | null>(null)
  const [statistics, setStatistics] = useState<Map<string, SellerListingStatistics>>(new Map())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef(request)
  requestRef.current = request
  const sequence = useRef(0)

  const reload = useCallback(async () => {
    if (!wallet || !enabled) return
    // Only the newest request may update the table, so fast paging cannot show an older page.
    const current = ++sequence.current
    const send = (path: string) => requestRef.current(wallet, path)
    setLoading(true)
    setError(null)
    try {
      const result = await fetchSellerListings<ApiListing>(send, wallet, query)
      if (current !== sequence.current) return
      setData(result)
      setLoading(false)
      const nextStatistics = await fetchSellerListingStatistics(send, wallet, result.listings.map(listing => listing.id))
      if (current === sequence.current) setStatistics(nextStatistics)
    } catch (failure) {
      if (current !== sequence.current) return
      setLoading(false)
      setError(failure instanceof Error ? failure.message : 'Your listings could not be loaded.')
    }
  }, [enabled, query, wallet])

  // Row actions finish after the seller may have changed page; always reload the current query.
  const reloadRef = useRef(reload)
  reloadRef.current = reload
  const refresh = useCallback(() => reloadRef.current(), [])

  useEffect(() => { void reload() }, [reload])
  useEffect(() => () => { sequence.current += 1 }, [])
  useVisibilityRefresh(refresh, enabled && wallet !== null)

  return { query, setQuery, data, statistics, loading, error, refresh }
}

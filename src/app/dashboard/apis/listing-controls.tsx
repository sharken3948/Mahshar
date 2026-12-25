'use client'

import { useEffect, useState } from 'react'
import { MAX_SELLER_LISTING_SEARCH_LENGTH, pageCount, pageRange, SELLER_LISTING_PAGE_SIZES, visiblePages, type SellerListingStatus } from '@/lib/seller-listings'
import styles from '../dashboard.module.css'

const SEARCH_DELAY_MS = 300

export function ListingToolbar({ search, status, onSearch, onStatus }: {
  search: string
  status: SellerListingStatus
  onSearch: (search: string) => void
  onStatus: (status: SellerListingStatus) => void
}) {
  const [text, setText] = useState(search)
  useEffect(() => {
    if (text === search) return
    const timer = setTimeout(() => onSearch(text), SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [onSearch, search, text])

  return (
    <div className={styles.listingToolbar}>
      <input type="search" aria-label="Search your APIs by name" placeholder="Search by name" value={text} maxLength={MAX_SELLER_LISTING_SEARCH_LENGTH} onChange={event => setText(event.target.value)} />
      <label>Status <select value={status} onChange={event => onStatus(event.target.value as SellerListingStatus)}>
        <option value="all">All</option><option value="active">Active</option><option value="inactive">Inactive</option>
      </select></label>
    </div>
  )
}

export function ListingPagination({ page, pageSize, selectedPageSize, total, loading, onPage, onPageSize }: {
  page: number
  pageSize: number
  selectedPageSize: number
  total: number
  loading: boolean
  onPage: (page: number) => void
  onPageSize: (pageSize: number) => void
}) {
  const pages = pageCount(total, pageSize)
  const { from, to } = pageRange(page, pageSize, total)
  const first = page <= 1
  const last = page >= pages
  return (
    <div className={styles.listingPagination}>
      <span role="status">{loading ? 'Loading…' : `Showing ${from} to ${to} of ${total}`}</span>
      <nav aria-label="My Listed APIs pages">
        <button type="button" disabled={first} onClick={() => onPage(1)}>First</button>
        <button type="button" disabled={first} onClick={() => onPage(page - 1)}>Previous</button>
        {visiblePages(page, pages).map(number => <button key={number} type="button" aria-label={`Page ${number}`} aria-current={number === page ? 'page' : undefined} onClick={() => onPage(number)}>{number}</button>)}
        <button type="button" disabled={last} onClick={() => onPage(page + 1)}>Next</button>
        <button type="button" disabled={last} onClick={() => onPage(pages)}>Last</button>
      </nav>
      <label>Rows <select value={selectedPageSize} onChange={event => onPageSize(Number(event.target.value))}>
        {SELLER_LISTING_PAGE_SIZES.map(size => <option key={size} value={size}>{size}</option>)}
      </select></label>
    </div>
  )
}

export type DashboardDataStatus = 'idle' | 'loading' | 'loaded' | 'stale' | 'degraded' | 'unavailable'

export function startIndependentDashboardLoads<TMarketplace, TSupplemental>(
  marketplace: () => Promise<TMarketplace>,
  supplemental: () => Promise<TSupplemental>,
) {
  return {
    marketplace: marketplace(),
    supplemental: supplemental(),
  }
}

export function resolveDashboardStatus(input: {
  sellerSucceeded: boolean
  activitySucceeded: boolean
  hasData: boolean
}): DashboardDataStatus {
  if (input.sellerSucceeded && input.activitySucceeded) return 'loaded'
  if (input.hasData) return input.sellerSucceeded || input.activitySucceeded ? 'degraded' : 'stale'
  return 'unavailable'
}

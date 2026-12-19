import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { resolveDashboardStatus, startIndependentDashboardLoads } from '../../src/lib/dashboard-data-state'

test('supplemental wallet reads do not delay marketplace completion', async () => {
  let supplementalFinished = false
  const loads = startIndependentDashboardLoads(
    async () => 'marketplace-ready',
    () => new Promise<string>(resolve => setTimeout(() => {
      supplementalFinished = true
      resolve('balance-ready')
    }, 25)),
  )
  assert.equal(await loads.marketplace, 'marketplace-ready')
  assert.equal(supplementalFinished, false)
  assert.equal(await loads.supplemental, 'balance-ready')
})

test('initial marketplace refresh includes seller activity without coupling to wallet providers', () => {
  const source = readFileSync('src/app/dashboard/dashboard-workspace.tsx', 'utf8')
  assert.match(source, /const fetchSellerCalls = useCallback/)
  assert.match(source, /new URLSearchParams\(\{ seller_wallet: wallet, recent: '1', limit: '100' \}\)/)
  assert.match(source, /appendApiIds\(params, apiIds\)/)
  assert.match(source, /fetchSellerCalls\(displayedApiIds\)/)
  assert.match(source, /Promise\.all\(\[\s*fetchSellerCalls\(displayedApiIds\),\s*fetchBuyerCalls\(\),/)
  assert.match(source, /await loads\.marketplace/)
  assert.match(source, /void loads\.supplemental/)
})

test('empty success is distinct from unavailable marketplace data', () => {
  assert.equal(resolveDashboardStatus({ sellerSucceeded: true, activitySucceeded: true, hasData: false }), 'loaded')
  assert.equal(resolveDashboardStatus({ sellerSucceeded: false, activitySucceeded: false, hasData: false }), 'unavailable')
})

test('partial failure preserves stale/degraded semantics', () => {
  assert.equal(resolveDashboardStatus({ sellerSucceeded: true, activitySucceeded: false, hasData: true }), 'degraded')
  assert.equal(resolveDashboardStatus({ sellerSucceeded: false, activitySucceeded: false, hasData: true }), 'stale')
})

test('dashboard retry can return to loaded after a transient failure', () => {
  const failed = resolveDashboardStatus({ sellerSucceeded: false, activitySucceeded: false, hasData: false })
  const recovered = resolveDashboardStatus({ sellerSucceeded: true, activitySucceeded: true, hasData: false })
  assert.equal(failed, 'unavailable')
  assert.equal(recovered, 'loaded')
})


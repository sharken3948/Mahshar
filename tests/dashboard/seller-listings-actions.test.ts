import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { renderStart, state } from './register.mjs'
import { DashboardWorkspaceProvider } from '../../src/app/dashboard/dashboard-workspace'
import { useSellerListings } from '../../src/app/dashboard/apis/use-seller-listings'

function renderWorkspace() {
  renderStart()
  const shell = DashboardWorkspaceProvider({ children: null })
  return (shell.type as (props: unknown) => any)(shell.props).props.value
}
async function settle() { for (let index = 0; index < 12; index++) await setImmediate() }

test('activate and deactivate work for a listing that is not in the first-page preview', async () => {
  const calls: Array<{ url: string; method?: string; body?: any }> = []
  const originalFetch = globalThis.fetch
  let patchStatus = 200
  globalThis.fetch = (async (input: any, init?: any) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined })
    if (String(input).endsWith('/verify')) return Response.json({ success: true })
    return patchStatus === 200 ? Response.json({ success: true }) : Response.json({ error: 'Listing changed; reload before editing' }, { status: patchStatus })
  }) as typeof fetch
  try {
    const workspace = renderWorkspace()
    assert.equal(workspace.myApis.some((api: { id: string }) => api.id === 'page-9'), false)
    await workspace.toggleActive({ id: 'page-9', is_active: true, verified_at: '2026-01-01' })
    assert.deepEqual(calls, [{ url: '/api/apis/page-9', method: 'PATCH', body: { seller_wallet: state.address, is_active: false } }])

    calls.length = 0
    await workspace.toggleActive({ id: 'page-9', is_active: false, verified_at: '2026-01-01' })
    assert.deepEqual(calls.map(call => [call.url, call.body?.is_active]), [['/api/apis/page-9', true]])

    calls.length = 0
    await workspace.toggleActive({ id: 'page-9', is_active: false, verified_at: null })
    assert.deepEqual(calls.map(call => call.url), ['/api/apis/page-9/verify', '/api/apis/page-9'])
    assert.equal(renderWorkspace().apiActionError, null)

    patchStatus = 409
    await workspace.toggleActive({ id: 'page-9', is_active: true, verified_at: '2026-01-01' })
    assert.equal(renderWorkspace().apiActionError, 'Listing changed; reload before editing')
  } finally { globalThis.fetch = originalFetch }
})

test('a slow older page never replaces the newer one, and refresh keeps the current page', async () => {
  state.slots = []; state.effects = []
  const pending: Array<{ path: string; resolve: (response: Response) => void }> = []
  const request = (_wallet: string, path: string) => path.startsWith('/api/seller/listings')
    ? new Promise<Response>(resolve => pending.push({ path, resolve }))
    : Promise.resolve(Response.json(path.startsWith('/api/seller/calls') ? { groups: [] } : { earnings_by_api: [] }))
  const render = () => {
    renderStart()
    const result = useSellerListings({ wallet: '0xabc', enabled: true, request })
    for (const effect of state.effects.splice(0)) effect()
    return result
  }
  const answer = (index: number, page: number) => pending[index].resolve(Response.json({ listings: [{ id: `row-${page}` }], page, limit: 50, total: 706, page_count: 15 }))

  const first = render()
  first.setQuery((query: any) => ({ ...query, page: 2 }))
  render()
  assert.deepEqual(pending.map(item => new URLSearchParams(item.path.split('?')[1]).get('page')), ['1', '2'])
  answer(1, 2); await settle()
  answer(0, 1); await settle()
  const current = render()
  assert.equal(current.data?.page, 2)
  assert.equal(current.loading, false)

  // A row action that began on page 1 finishes after the seller moved to page 2.
  void first.refresh()
  assert.equal(new URLSearchParams(pending[2].path.split('?')[1]).get('page'), '2')
})

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextRequest } from 'next/server'
import { alice, bob, origin, reset, sessionHeaders } from '../marketplace/fixtures'
import { sql, boundary } from './postgres-adapter'
import { databaseStore, tick } from '../../src/lib/free-api-worker/runtime'
import { Network } from '../../src/lib/free-api-worker/network'
import { evaluate } from '../../src/lib/free-api-worker/pipeline'
import { OWNER, lead, usableCandidates, type Candidate } from '../../src/lib/free-api-worker/model'
import * as status from '../../src/app/api/admin/free-api-worker/status/route'
import * as control from '../../src/app/api/admin/free-api-worker/control/route'
import * as removal from '../../src/app/api/admin/free-api-worker/remove/route'
import { CandidateTable } from '../../src/app/admin/free-api-worker/worker-client'

export const output = 'isolated-validation/free-api-worker-replacement/admin-phase1'
export const owner = { ...alice, address: OWNER } as const
export function request(path: string, method = 'GET', body?: unknown, account: typeof alice | null = owner, evilOrigin?: string) {
  const headers: Record<string, string> = account ? sessionHeaders(account) : {}
  if (evilOrigin) headers.origin = evilOrigin
  if (body) headers['content-type'] = 'application/json'
  return new NextRequest(origin + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) })
}
async function main() {
  reset(); process.env.ADMIN_WALLETS = OWNER + ',' + alice.address
  mkdirSync(output, { recursive: true })
  const { importInventory, loadInventory } = await import('../../scripts/free-api-worker-import.mjs')
  const store = await databaseStore()
  assert.equal((await status.GET(request('/status', 'GET', undefined, null))).status, 401)
  assert.equal((await status.GET(request('/status', 'GET', undefined, bob))).status, 403)
  assert.equal((await control.POST(request('/control', 'POST', { action: 'start' }, alice))).status, 403)
  assert.equal((await control.POST(request('/control', 'POST', { action: 'start' }, owner, 'https://evil.example'))).status, 403)
  assert.equal((await removal.POST(request('/remove', 'POST', { ids: ['f'.repeat(64)], confirmed: true }, alice))).status, 403)
  assert.equal((await removal.POST(request('/remove', 'POST', { ids: ['f'.repeat(64)] }))).status, 400)
  assert.equal((await removal.POST(request('/remove', 'POST', { ids: ['f'.repeat(64)], confirmed: true }, owner, 'https://evil.example'))).status, 403)
  const seed = await loadInventory()
  await store.admit(seed.rows.slice(0, 2).map(row => row.lead))
  const imported = await importInventory(store)
  assert.equal(imported.ready, 656)
  const initial = await store.candidates()
  assert.equal(initial.length, 3619)
  assert.equal(initial.filter(row => row.completedAt).length, 3619)
  const { rows: source } = await loadInventory()
  for (const row of initial) {
    const saved = source.find(candidate => candidate.lead.id === row.lead.id)!
    assert.deepEqual(row.lead, saved.lead); assert.deepEqual(row.result, saved.result)
  }
  const snapshot = sql("SELECT md5(string_agg(row_to_json(a)::text,'' ORDER BY id)) FROM public.free_worker_apis a")
  await importInventory(store)
  assert.equal(sql("SELECT md5(string_agg(row_to_json(a)::text,'' ORDER BY id)) FROM public.free_worker_apis a"), snapshot)
  assert.equal(sql("SELECT sum(jsonb_array_length(saved_inventory->'aliases')) FROM public.free_worker_apis"), '14')
  const listed: Candidate[] = []
  const oldInventoryBytes = Buffer.byteLength(JSON.stringify(initial))
  let firstStatusDatabaseBytes = 0, firstStatusResponseBytes = 0
  boundary.queries = []
  for (let page = 1; page <= 27; page++) {
    const response = await status.GET(request('/status?page=' + page)); assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const body = await response.json(); assert.equal(body.total, 656); listed.push(...body.candidates)
    if (page === 1) {
      firstStatusDatabaseBytes = boundary.queries.reduce((total, query) => total + query.responseBytes, 0)
      firstStatusResponseBytes = Buffer.byteLength(JSON.stringify(body))
      assert.ok(firstStatusDatabaseBytes < oldInventoryBytes,
        `compact status bytes ${firstStatusDatabaseBytes} must be below full inventory ${oldInventoryBytes}`)
    }
  }
  assert.equal(new Set(listed.map(row => row.lead.id)).size, 656)
  const html = renderToStaticMarkup(createElement(CandidateTable, { candidates: listed }))
  assert.ok(html.includes('Saved evidence') && html.includes('Select all visible filtered candidates'))
  assert.ok(!html.includes('<th>Commercial permission'))
  writeFileSync(output + '/ready-656.html', '<!doctype html><meta charset="utf-8"><title>Isolated Admin · 656 candidates</title>' + html)
  // Existing completed results, including NOT VERIFIED and saved retry dates, never retest on Start.
  assert.equal((await control.POST(request('/control', 'POST', { action: 'start' }))).status, 202)
  let generation = (await store.state()).generation
  const forbidden = new Network(async () => { throw new Error('Completed inventory must not make requests') })
  assert.equal(await tick(store, generation, forbidden), 'done')
  assert.equal((await store.state()).status, 'completed')
  assert.equal(sql("SELECT md5(string_agg(row_to_json(a)::text,'' ORDER BY id)) FROM public.free_worker_apis a"), snapshot)
  // Synthetic unfinished records exercise the real pipeline and DB; no third-party calls.
  const fixtures = Array.from({ length: 113 }, (_, i) => lead({ name: 'Phase1 Books ' + i, description: 'Book data API',
    docs: `https://phase1.example.org/docs/${i}`, sources: ['https://phase1.example.org/'], auth: 'none' })!)
  await store.admit(fixtures)
  assert.equal((await control.POST(request('/control', 'POST', { action: 'start' }))).status, 202)
  generation = (await store.state()).generation
  const hits = new Map<string, number>()
  let inFlight = 0, peak = 0, stopOnRequest = true
  const network = new Network(async input => {
    const url = new URL(input)
    if (url.pathname === '/robots.txt') return new Response('', { status: 404 })
    if (url.pathname.startsWith('/docs/')) return new Response('GET https://phase1.example.org/books/' + url.pathname.split('/').at(-1))
    if (url.pathname.startsWith('/books/')) {
      hits.set(url.href, (hits.get(url.href) ?? 0) + 1); inFlight++; peak = Math.max(peak, inFlight)
      if (stopOnRequest) { stopOnRequest = false; assert.equal((await control.POST(request('/control', 'POST', { action: 'stop' }))).status, 202) }
      await new Promise(resolve => setTimeout(resolve, 2)); inFlight--
      return Response.json({ books: [{ title: 'Saved book ' + url.pathname }] })
    }
    return new Response('', { status: 404 })
  })
  assert.equal(await tick(store, generation, network), 'done')
  const stopped = await store.candidates()
  const firstDone = stopped.filter(row => row.lead.name.startsWith('Phase1') && row.completedAt).length
  assert.ok(firstDone > 0 && firstDone <= 3, JSON.stringify(stopped.filter(row => row.lead.name.startsWith('Phase1') && row.result)))
  assert.equal((await store.state()).status, 'stopped')
  assert.equal(network.documentBytes, 0)
  // Fresh Store instance proves persistence across process/service boundaries.
  const resumedStore = await databaseStore()
  assert.equal((await control.POST(request('/control', 'POST', { action: 'resume' }))).status, 202)
  generation = (await resumedStore.state()).generation
  const batches: number[] = []
  let lastCount = firstDone
  for (;;) {
    const next = await tick(resumedStore, generation, network)
    assert.equal(network.documentBytes, 0)
    const count = (await resumedStore.candidates()).filter(row => row.lead.name.startsWith('Phase1') && row.completedAt).length
    batches.push(count - lastCount); lastCount = count
    if (next === 'done') break
  }
  assert.deepEqual(batches, [50, 50, 113 - firstDone - 100])
  assert.equal(lastCount, 113); assert.ok(peak <= 3)
  assert.ok([...hits.values()].every(count => count === 1))
  // Terms-only resumption must reuse a successful API request rather than dispatch it again.
  const completed = (await store.candidates()).find(row => row.lead.id === fixtures[0].id)!
  const countBefore = hits.size
  const terms = await evaluate(completed.lead, network, { ...completed.result!, termsChecked: false })
  assert.equal(terms.termsChecked, true); assert.equal(hits.size, countBefore)
  assert.ok([...hits.values()].every(count => count === 1))
  // Simulated crash leaves a lease; no overlapping Resume, then expiry allows checkpoint recovery.
  const crashed = lead({ ...fixtures[0], name: 'Crash fixture', docs: 'https://phase1.example.org/docs/crash' })!
  await store.admit([crashed]); await store.control('resume')
  const claimed = (await store.claim((await store.state()).generation))[0]
  await store.checkpoint(claimed, { ...completed.result!, termsChecked: false })
  await store.control('stop')
  assert.equal((await control.POST(request('/control', 'POST', { action: 'resume' }))).status, 409)
  sql("UPDATE public.free_worker_apis SET lease_until=now()-interval '1 second' WHERE token IS NOT NULL")
  await store.control('resume')
  const recovered = (await store.claim((await store.state()).generation))[0]
  assert.equal(recovered.lead.id, crashed.id); assert.notEqual(recovered.token, claimed.token)
  assert.deepEqual(recovered.result!.tests, completed.result!.tests)
  assert.equal(recovered.result!.termsChecked, false)
  assert.equal(sql(`SELECT public.free_worker_save('${claimed.lead.id}','${claimed.token}','{}')`), 'f')
  await store.release(recovered); await store.control('stop')
  boundary.failStart = true
  assert.equal((await control.POST(request('/control', 'POST', { action: 'resume' }))).status, 503)
  assert.equal((await store.state()).status, 'stopped'); boundary.failStart = false
  // Remove only fixtures to preserve the real 656 during isolated tests.
  const fixtureReady = usableCandidates(await store.candidates()).filter(row => row.lead.name.startsWith('Phase1'))
  const removeResponse = await removal.POST(request('/remove', 'POST', { ids: fixtureReady.map(row => row.lead.id), confirmed: true }))
  assert.equal(removeResponse.status, 200); assert.equal((await removeResponse.json()).removed, 113)
  await store.admit(fixtures)
  assert.equal(usableCandidates(await store.candidates()).length, 656)
  assert.equal(sql("SELECT count(*) FROM public.free_worker_apis WHERE removed_at IS NOT NULL"), '114', '113 selected fixtures plus the interrupted endpoint alias are suppressed')
  // Endpoint alias of a removed API cannot become visible, even with a different identity.
  const alias = lead({ ...fixtures[0], name: 'Alias fixture', docs: 'https://phase1.example.org/docs/alias' })!
  await store.admit([alias]); await store.control('resume')
  const aliases = await store.claim((await store.state()).generation)
  for (const row of aliases) await store.save(row, completed.result!)
  await store.control('stop')
  assert.equal(usableCandidates(await store.candidates()).length, 656)
  assert.equal(sql('SELECT count(*) FROM public.api_listings'), '1')
  // Clean test-only rows, never touch the imported source or shared products.
  sql("DELETE FROM public.free_worker_apis WHERE documentation_url LIKE 'https://phase1.example.org/%'")
  assert.equal(usableCandidates(await store.candidates()).length, 656)
  const report = { source: 3633, canonicalRecords: 3619, ready: 656, preservedAliases: 14,
    measuredBytes: { oldFullInventory: oldInventoryBytes, routineDatabaseResponses: firstStatusDatabaseBytes,
      routineHttpResponse: firstStatusResponseBytes },
    batches, inFlightPeak: peak, repeatedFunctionalTests: 0, cacheBytesAfterEveryBatch: 0,
    checks: ['real inventory import', 'idempotent reimport', 'preserved endpoints/evidence/history', 'authenticated Admin route and table',
      'Start', 'Stop drains in-flight work', 'Resume', 'durable progress', '50 per batch', 'automatic continuation',
      'crash lease recovery', 'stale-token fencing', 'partial terms resume without API retest', 'confirmed bulk removal',
      'persistent suppression and alias suppression', 'owner and CSRF enforcement', 'no Marketplace writes'],
    scope: 'Disposable local PostgreSQL; no Production, discovery or third-party API tests' }
  writeFileSync(output + '/report.json', JSON.stringify(report, null, 2))
  console.log('PASS Phase 1:', JSON.stringify(report))
  if (process.env.FREE_WORKER_BROWSER === '1') await require('./phase1-browser').verifyBrowser()
}
main().catch(error => { console.error(error); process.exitCode = 1 })

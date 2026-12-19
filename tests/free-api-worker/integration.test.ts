import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextRequest } from 'next/server'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { alice, bob, origin, reset, sessionHeaders } from '../marketplace/fixtures'
import { boundary } from './postgres-adapter'
import { databaseStore, tick } from '../../src/lib/free-api-worker/runtime'
import { Network } from '../../src/lib/free-api-worker/network'
import { lead, OWNER, usable, usableCandidates, summary, emptyResult, type Candidate } from '../../src/lib/free-api-worker/model'
import * as status from '../../src/app/api/admin/free-api-worker/status/route'
import * as details from '../../src/app/api/admin/free-api-worker/details/route'
import * as control from '../../src/app/api/admin/free-api-worker/control/route'
import { CandidateTable } from '../../src/app/admin/free-api-worker/worker-client'

async function main() {
  reset(); process.env.ADMIN_WALLETS = OWNER + ',' + alice.address
  const store = await databaseStore()
  const owner = { ...alice, address: OWNER } as const
  function request(path: string, method = 'GET', account?: typeof alice, action?: string, evilOrigin?: string) {
    const headers: Record<string, string> = account ? sessionHeaders(account) : {}
    if (evilOrigin) headers.origin = evilOrigin
    if (action) headers['content-type'] = 'application/json'
    return new NextRequest(origin + path, { method, headers, ...(action ? { body: JSON.stringify({ action }) } : {}) })
  }
  assert.equal((await status.GET(request('/api/admin/free-api-worker/status'))).status, 401)
  assert.equal((await status.GET(request('/api/admin/free-api-worker/status', 'GET', bob))).status, 403)
  assert.equal((await control.POST(request('/api/admin/free-api-worker/control', 'POST', alice, 'start'))).status, 403)
  assert.equal((await control.POST(request('/api/admin/free-api-worker/control', 'POST', owner, 'start', 'https://evil.example'))).status, 403)
  assert.equal((await control.POST(request('/api/admin/free-api-worker/control', 'POST', owner, 'publish'))).status, 400)
  await store.control('stop')
  const started = await control.POST(request('/api/admin/free-api-worker/control', 'POST', owner, 'start'))
  assert.equal(started.status, 202); assert.equal(boundary.starts, 1)
  const generation = (await store.state()).generation
  const items = ['Books', 'Prohibited Books'].map(name => lead({ name, description: 'Book data API', docs: `https://fixture.example.org/${name.startsWith('Prohibited') ? 'banned' : 'docs'}`,
    auth: 'none', sources: ['https://catalog.example.org/'] })!)
  await store.admit(items); await store.admit(items)
  const renamed = { ...items[0], name: 'Books renamed', id: 'f'.repeat(64) }
  await store.admit([renamed]) // duplicate docs do not create a second service or break admission
  await store.discovered(generation, [])
  const network = new Network(async input => {
    const url = new URL(input)
    if (url.pathname === '/robots.txt') return new Response('', { status: 404 })
    if (url.pathname === '/docs') return new Response('GET https://fixture.example.org/books')
    if (url.pathname === '/banned') return new Response('You must not resell access to the Restricted Books API service. GET https://fixture.example.org/restricted-books')
    if (url.pathname === '/books') return Response.json({ books: [{ title: 'A real book' }] })
    if (url.pathname === '/restricted-books') return Response.json({ books: [{ title: 'Restricted book' }] })
    return new Response('', { status: 404 })
  })
  while (await tick(store, generation, network) === 'continue') { /* finite fixture */ }
  boundary.queries = []
  const response = await status.GET(request('/api/admin/free-api-worker/status', 'GET', owner))
  assert.equal(response.status, 200); assert.equal(response.headers.get('Cache-Control'), 'no-store')
  const body = await response.json()
  const preview = body.candidates.find((row: Candidate) => row.lead.name === 'Books')
  assert.ok(preview?.result?.technical === 'PASSED')
  assert.ok(!('evidence' in preview.result) && !('tests' in preview.result))
  const statusQueries = boundary.queries.filter(query => query.table === 'free_worker_apis')
  assert.ok(statusQueries.length <= 13, `bounded status queries: ${statusQueries.length}`)
  assert.ok(!statusQueries.some(query => /(^|,)result(,|$)/.test(query.columns)), 'routine status must not select full result JSON')
  assert.ok(statusQueries.some(query => query.rows === 25), 'candidate page is database-bounded to 25 rows')
  assert.ok(boundary.queries.length <= 14 && boundary.queries.length * 2 < 60,
    '30-second polling uses fewer database requests/minute than the prior production scan')
  assert.ok(statusQueries.reduce((total, query) => total + query.responseBytes, 0) < 100_000,
    'routine fixture status reads use compact database projections')
  assert.ok(!body.candidates.some((row: Candidate) => row.lead.name === 'Prohibited Books'))
  const searched = await status.GET(request('/api/admin/free-api-worker/status?q=Books', 'GET', owner))
  assert.equal(searched.status, 200); assert.equal((await searched.json()).total, 1)
  const all = await status.GET(request('/api/admin/free-api-worker/status?view=all', 'GET', owner))
  assert.ok((await all.json()).candidates.some((row: Candidate) => row.result?.permission === 'PROHIBITED'))
  assert.equal((await details.POST(request('/api/admin/free-api-worker/details', 'POST', bob, 'details'))).status, 403)
  const detailRequest = new NextRequest(origin + '/api/admin/free-api-worker/details', { method: 'POST', headers: {
    ...sessionHeaders(owner), 'content-type': 'application/json' }, body: JSON.stringify({ ids: [preview.lead.id] }) })
  const detailResponse = await details.POST(detailRequest)
  assert.equal(detailResponse.status, 200)
  const detailedCandidates = (await detailResponse.json()).candidates as Candidate[]
  assert.ok(usable(detailedCandidates[0].result))
  const completeInventory = await store.candidates()
  assert.deepEqual(body.summary, summary(completeInventory))
  assert.ok(JSON.stringify(body.candidates).length < JSON.stringify(completeInventory).length,
    'routine candidate response is smaller than the complete candidate inventory')
  const html = renderToStaticMarkup(createElement(CandidateTable, { candidates: detailedCandidates }))
  for (const label of ['Working endpoint', 'Source / docs', 'Technical:', 'Free access', 'Last successful validation', 'PASSED']) assert.ok(html.includes(label), label)
  assert.ok(!html.includes('<th>Commercial permission</th>'))
  const detailed = renderToStaticMarkup(createElement(CandidateTable, { candidates: detailedCandidates, showEvidence: true }))
  assert.ok(detailed.includes('Commercial permission') && detailed.includes('UNKNOWN'))
  assert.match(html, /fixture.example.org\/books/)
  // Replay real public evidence into the disposable Worker store, then read it
  // through the protected route and render the Admin's actual table component.
  const evidenceDir = resolve(process.env.FREE_WORKER_EVIDENCE_DIR ?? 'isolated-validation/free-api-worker-replacement')
  assert.ok(evidenceDir.startsWith(resolve('isolated-validation') + '/'))
  const live = JSON.parse(readFileSync(resolve(evidenceDir, process.env.FREE_WORKER_EVIDENCE_FILE ?? 'evaluation.json'), 'utf8')).rows as Candidate[]
  const unfinished = lead({ ...items[0], name: 'Resumable books', docs: 'https://fixture.example.org/resumable' })!
  await store.admit([unfinished]); await store.control('stop')
  const retryGeneration = await store.control('resume'), [firstClaim] = await store.claim(retryGeneration.generation)
  const success = detailedCandidates[0].result!
  await store.save(firstClaim,{ ...success, termsChecked: false, retryAt: new Date().toISOString() })
  await store.control('stop')
  const secondGeneration = await store.control('resume'), [retryClaim] = await store.claim(secondGeneration.generation)
  await store.save(retryClaim,{ ...emptyResult(unfinished.docs), technical: 'FAILED', reason: 'fixture_failure' })
  assert.equal((await store.candidates()).find(row => row.lead.id === unfinished.id)!.result!.lastSuccess,success.lastSuccess)
  // Starting failure cannot leave a running latch; Resume preserves existing results.
  await store.control('stop'); boundary.failStart = true
  assert.equal((await control.POST(request('/api/admin/free-api-worker/control', 'POST', owner, 'resume'))).status, 503)
  assert.equal((await store.state()).status, 'stopped')
  assert.ok((await store.candidates()).some(row => row.lead.name === 'Books' && usable(row.result)))
  await store.admit(live.map(row => row.lead))
  const evidenceRun = await store.control('resume')
  const evidence = new Map(live.map(row => [row.lead.id,row.result]))
  for (;;) {
    const claims = await store.claim(evidenceRun.generation)
    if (!claims.length) break
    for (const claim of claims) {
      const saved = evidence.get(claim.lead.id)
      assert.ok(saved, 'Only real evaluated candidates are admitted in the evidence replay')
      await store.save(claim,saved)
    }
  }
  await store.control('stop')
  const listed: Candidate[] = []
  for (let page = 1;; page++) {
    const response = await status.GET(request('/api/admin/free-api-worker/status?page='+page,'GET',owner))
    assert.equal(response.status,200)
    const current = await response.json()
    listed.push(...current.candidates.filter((row: Candidate) => evidence.has(row.lead.id)))
    if (page * current.pageSize >= current.total) break
  }
  assert.deepEqual(new Set(listed.map(row=>row.lead.id)),new Set(usableCandidates(live).map(row=>row.lead.id)))
  writeFileSync(resolve(evidenceDir, 'admin-usable.html'), '<!doctype html><meta charset="utf-8"><title>TEST ONLY — Free API Worker Admin evidence</title>'
    + renderToStaticMarkup(createElement(CandidateTable, { candidates: listed })))
  writeFileSync(resolve(evidenceDir, 'admin-evidence-summary.json'), JSON.stringify({
    renderedBy: 'Real public evidence → disposable PostgreSQL Store → authenticated status route → actual CandidateTable',
    listed: listed.length, ...summary(live),
  }, null, 2))
  console.log('PASS: real Admin authorization/origin guards → control → finite pipeline → disposable PostgreSQL → protected listing → actual Admin table; UNKNOWN visible, PROHIBITED excluded; failed-start recovery; live rows rendered')
}
main().catch(error => { console.error(error); process.exitCode = 1 })

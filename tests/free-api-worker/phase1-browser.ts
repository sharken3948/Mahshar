/** Browser integration boundary uses fixture wallet sessions; production auth stays unchanged. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { buildSync } from 'esbuild'
import { writeFileSync, appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { NextRequest } from 'next/server'
import { alice, origin, sessionHeaders } from '../marketplace/fixtures'
import { boundary, sql } from './postgres-adapter'
import { databaseStore, tick } from '../../src/lib/free-api-worker/runtime'
import { Network } from '../../src/lib/free-api-worker/network'
import { OWNER, lead, usableCandidates } from '../../src/lib/free-api-worker/model'
import * as status from '../../src/app/api/admin/free-api-worker/status/route'
import * as details from '../../src/app/api/admin/free-api-worker/details/route'
import * as control from '../../src/app/api/admin/free-api-worker/control/route'
import * as removal from '../../src/app/api/admin/free-api-worker/remove/route'

export async function verifyBrowser() {
  const stage = (message: string) => appendFileSync('/tmp/mahshar-phase1-browser-progress.log', new Date().toISOString() + ' ' + message + '\n')
  stage('browser verification entered')
  const { chromium } = require(process.env.FREE_WORKER_PLAYWRIGHT_MODULE!)
  const store = await databaseStore()
  const output = 'isolated-validation/free-api-worker-replacement/admin-phase1'
  stage('bundle started')
  const temporary = mkdtempSync('/tmp/mahshar-worker-browser-')
  writeFileSync(temporary + '/wallet.js', `export const useAccount=()=>({address:'${OWNER}'});`)
  writeFileSync(temporary + '/session.js', `const request=(...args)=>fetch(...args);export const useMarketplaceSession=()=>({wallet:'${OWNER}',request});`)
  const bundle = buildSync({ stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client';
    import { FreeApiWorkerClient } from './src/app/admin/free-api-worker/worker-client';
    createRoot(document.getElementById('root')).render(<FreeApiWorkerClient />);`, resolveDir: process.cwd(), loader: 'tsx' },
    outfile: '/tmp/mahshar-phase1-browser.js', bundle: true, write: false, platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"development"' }, alias: {
      wagmi: temporary + '/wallet.js', '@/components/MarketplaceSessionProvider': temporary + '/session.js',
    } })
  rmSync(temporary, { recursive: true, force: true })
  stage('bundle completed')
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text
  const css = bundle.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? ''
  const server = createServer(async (incoming, outgoing) => {
    try {
      if (incoming.url === '/app.js') { outgoing.setHeader('content-type', 'application/javascript'); outgoing.end(js); return }
      if (incoming.url === '/app.css') { outgoing.setHeader('content-type', 'text/css'); outgoing.end(css); return }
      if (!incoming.url?.startsWith('/api/')) { outgoing.setHeader('content-type', 'text/html'); outgoing.end('<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head><body style="background:#0b111b"><div id="root"></div><script src="/app.js"></script></body></html>'); return }
      const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString()
      const headers = { ...sessionHeaders({ ...alice, address: OWNER }), ...(body ? { 'content-type': 'application/json' } : {}) }
      const request = new NextRequest(origin + incoming.url, { method: incoming.method, headers, ...(body ? { body } : {}) })
      const response = incoming.url.includes('/status') ? await status.GET(request)
        : incoming.url.includes('/control') ? await control.POST(request)
          : incoming.url.includes('/details') ? await details.POST(request) : await removal.POST(request)
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(await response.text())
    } catch (error) { outgoing.statusCode = 500; outgoing.end(String(error)) }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  let browser: any
  try {
  stage('chromium launch')
  browser = await chromium.launch({ headless: true, timeout: 15000, env: { ...process.env,
    LD_LIBRARY_PATH: [process.env.FREE_WORKER_BROWSER_LIBRARY_PATH, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') } })
  stage('chromium ready')
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const errors: string[] = [], httpErrors: string[] = []
  page.on('pageerror', (error: Error) => errors.push(error.message))
  page.on('response', (response: any) => { if (response.status() >= 400) httpErrors.push(response.url() + ':' + response.status()) })
  // Browser is prohibited from reaching third-party endpoints, including accidental links.
  await page.route('**/*', (route: any) => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
    stage('loading actual Admin UI')
    await page.goto(`http://127.0.0.1:${address.port}`)
    await page.getByText('Page 1 · 656 results', { exact: true }).waitFor()
    assert.equal(await page.locator('tbody tr').count(), 25)
    assert.equal(await page.getByRole('button', { name: 'Bulk List', exact: true }).isDisabled(), true)
    assert.equal(await page.locator('th').filter({ hasText: /UNKNOWN|ALLOWED|REVIEW_REQUIRED/ }).count(), 0)
    await page.getByLabel('Select all visible filtered candidates').check()
    assert.equal(await page.locator('tbody input:checked').count(), 25)
    await page.getByRole('button', { name: 'Remove selected', exact: true }).click()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    assert.equal(usableCandidates(await store.candidates()).length, 656)
    await page.getByLabel('Select all visible filtered candidates').uncheck()
    await page.locator('tbody details summary').first().click()
    assert.ok(await page.locator('tbody details').first().innerText())
    await page.screenshot({ path: resolve(output, 'admin-ready-656.png'), fullPage: true })
    stage('656 UI and selection verified')
    // Actual Start → existing workflow loop → batch step → PostgreSQL → browser polling.
    const fixtures = Array.from({ length: 103 }, (_, i) => lead({ name: 'Browser Books ' + i, description: 'Book data API',
      docs: `https://browser.example.org/docs/${i}`, auth: 'none', sources: ['https://browser.example.org/'] })!)
    await store.admit(fixtures)
    const requests = new Map<string, number>(), batchSizes: number[] = []
    boundary.runStep = async generation => {
      const before = (await store.candidates()).filter(row => row.completedAt).length
      const network = new Network(async input => {
        const url = new URL(input)
        if (url.pathname === '/robots.txt') return new Response('', { status: 404 })
        if (url.pathname.startsWith('/docs/')) return new Response('GET https://browser.example.org/books/' + url.pathname.split('/').at(-1))
        if (url.pathname.startsWith('/books/')) {
          requests.set(url.href, (requests.get(url.href) ?? 0) + 1)
          await new Promise(resolve => setTimeout(resolve, 50))
          return Response.json({ books: [{ title: 'Browser fixture book' }] })
        }
        return new Response('', { status: 404 })
      })
      const result = await tick(store, generation, network)
      assert.equal(network.documentBytes, 0)
      const after = (await store.candidates()).filter(row => row.completedAt).length
      batchSizes.push(after - before)
      return result
    }
    await page.getByRole('button', { name: 'Start', exact: true }).click()
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor()
    const stopped = page.waitForResponse((response: any) => response.url().includes('/control') && response.request().postData()?.includes('stop'))
    await page.getByRole('button', { name: 'Stop', exact: true }).click()
    await stopped
    await boundary.run
    assert.equal((await store.state()).status, 'stopped')
    assert.ok(requests.size < 103)
    const resumed = page.waitForResponse((response: any) => response.url().includes('/control') && response.request().postData()?.includes('resume'))
    await page.getByRole('button', { name: 'Resume', exact: true }).click({ timeout: 20000 })
    await resumed
    await boundary.run
    await page.getByText('Page 1 · 759 results', { exact: true }).waitFor({ timeout: 30000 })
    assert.equal((await store.state()).status, 'completed')
    assert.equal(requests.size, 103); assert.ok([...requests.values()].every(count => count === 1))
    assert.ok(batchSizes.every(size => size <= 50)); assert.ok(batchSizes.includes(50))
    // Filtered selection, individual selection and confirmation perform real internal removal.
    await page.getByPlaceholder('API or provider').fill('Browser Books')
    await page.getByText('Page 1 · 103 results', { exact: true }).waitFor()
    await page.locator('tbody input[type=checkbox]').first().check()
    assert.equal(await page.locator('tbody input:checked').count(), 1)
    await page.getByLabel('Select all visible filtered candidates').check()
    assert.equal(await page.locator('tbody input:checked').count(), 25)
    await page.getByRole('button', { name: 'Remove selected', exact: true }).click()
    await page.getByRole('button', { name: 'Confirm removal', exact: true }).click()
    await page.getByText('Page 1 · 78 results', { exact: true }).waitFor()
    await page.reload()
    await page.getByText('Page 1 · 734 results', { exact: true }).waitFor()
    await store.admit(fixtures)
    assert.equal(usableCandidates(await store.candidates()).length, 734)
    assert.deepEqual(errors, []); assert.deepEqual(httpErrors, [])
    writeFileSync(output + '/browser.json', JSON.stringify({ readyBefore: 656, fixtureCount: 103, batchSizes, actualConfirmedRemoval: 25,
      consoleErrors: errors, httpErrors, checks: ['656 rendered via real route', 'individual selection', 'all visible filtered selection',
        'cancel preserves candidates', 'confirmed removal', 'removal persists after reload/admission', 'saved evidence details',
        'Start → workflow → batch step', 'Stop', 'Resume', 'automatic batches', 'Bulk List disabled'],
      boundary: 'Isolated fixture wallet and Workflow dispatch; actual UI, route handlers, workflow loop, pipeline and PostgreSQL. No external API requests.' }, null, 2))
    console.log('PASS browser: actual React UI → protected Admin handlers → PostgreSQL; Start/Stop/Resume; auto batches; selection/removal; 656 originals preserved')
  } finally {
    boundary.runStep = null
    await browser?.close(); await new Promise<void>(resolve => server.close(() => resolve()))
    sql("DELETE FROM public.free_worker_apis WHERE documentation_url LIKE 'https://browser.example.org/%'")
    assert.equal(usableCandidates(await store.candidates()).length, 656)
  }
}

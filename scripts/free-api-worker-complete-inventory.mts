/** One finite pass over a frozen local inventory. No discovery, DB, wallet or publishing. */
import { readFile, writeFile, readdir, mkdir, open, unlink, rename } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FileStore } from './free-api-worker-evaluate.mjs'
import type { Candidate } from '../src/lib/free-api-worker/model'
import type { Page } from '../src/lib/free-api-worker/network'
const require = createRequire(import.meta.url)
const { digest } = require('../src/lib/free-api-worker/model')
const { Network, safeReadUrl, credentialPayload } = require('../src/lib/free-api-worker/network')
const { evaluate } = require('../src/lib/free-api-worker/pipeline')
const { safeOutboundFetch } = require('../src/lib/outbound-fetch')
const { SOURCES } = require('../src/lib/free-api-worker/discovery')
const base = resolve('isolated-validation/free-api-worker-replacement')
const root = join(base, 'inventory-completion')
const read = async (file: string) => JSON.parse(await readFile(file, 'utf8'))
const persist = async (file: string, value: unknown) => {
  await writeFile(file + '.tmp', JSON.stringify(value), { mode: 0o600 })
  await rename(file + '.tmp', file)
}
await mkdir(join(root, 'pages'), { recursive: true })
if (process.argv.includes('--repair')) {
  await import(new URL('../isolated-validation/free-api-worker-replacement/inventory-completion/repair.mjs', import.meta.url).href)
  process.exit(0)
}
if (!process.argv.includes('--batch')) {
  let failuresWithoutProgress = 0
  for (;;) {
    let before = 0, total = (await read(join(root, 'pending-existing.json'))).length
    try { before = (await read(join(root, 'evaluation.json'))).rows.filter((r: Candidate) => r.result && r.result.reason !== 'worker_stopped').length }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (before === total) break
    const code = await new Promise<number | null>((done, reject) => {
      const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--batch'], { stdio: 'inherit' })
      child.once('error', reject); child.once('exit', done)
    })
    const after = (await read(join(root, 'evaluation.json'))).rows.filter((r: Candidate) => r.result && r.result.reason !== 'worker_stopped').length
    console.log(JSON.stringify({ checkpoint: after, total, batchSize: 50, exitCode: code, documentMemoryReleased: true }))
    failuresWithoutProgress = after > before ? 0 : failuresWithoutProgress + 1
    if (failuresWithoutProgress >= 2) throw new Error('Batch made no progress twice; checkpoint retained for repair')
  }
  process.exit(0)
}
const lockPath = join(root, 'processing.lock')
try {
  const pid = Number(await readFile(lockPath, 'utf8'))
  try { process.kill(pid, 0); throw new Error('Inventory batch already running') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  await unlink(lockPath)
} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
const lock = await open(lockPath, 'wx')
await lock.writeFile(String(process.pid)); await lock.close()
let stopping = false
process.on('SIGINT', () => { stopping = true })
process.on('SIGTERM', () => { stopping = true })
const paths = new Map<string, string[]>()
for (const folder of ['pages', 'validation-438/pages', 'commercial-review-415/pages', 'inventory-completion/pages']) {
  for (const file of await readdir(join(base, folder))) {
    if (!/^[a-f0-9]{64}(?:-[a-f0-9]{64})?\.json$/.test(file)) continue
    const key = file.slice(0, 64)
    paths.set(key, [...(paths.get(key) ?? []), join(base, folder, file)])
  }
}
const memo = new Map<string, Promise<Page | null>>()
async function saved(url: string): Promise<Page | null> {
  if (!memo.has(url)) memo.set(url, (async () => {
    for (const path of [...(paths.get(digest(url)) ?? [])].reverse()) {
      let page
      try { page = await read(path) } catch (error) {
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (page.url !== url || page.status !== 200 || page.credentialRedacted || credentialPayload(page.body)) continue
      if (!page.binary && digest(page.body) !== page.sha256) continue
      return page
    }
    return null
  })())
  try { return await memo.get(url)! }
  finally { memo.delete(url) }
}
const prior = (await read(join(base, 'evaluation.json'))).rows as Candidate[]
const latest = await read(join(base, 'commercial-review-64/all-candidates.json')) as Candidate[]
const priorSuccess = new Map<string, string>()
for (const row of [...prior, ...latest]) {
  if (row.result?.technical !== 'PASSED' || !row.result.endpoint || !row.result.lastSuccess) continue
  for (const test of row.result.tests) if (test.url === row.result.endpoint && test.status === 200 && test.sha256) {
    priorSuccess.set(test.url + '#' + test.sha256, row.result.lastSuccess)
  }
}
try {
  const savedState = await read(join(root, 'evaluation.json'))
  let interrupted = false
  for (const row of savedState.rows) if (row.result?.reason === 'worker_stopped') {
    (row.history ??= []).push(row.result); row.result = null; row.retryAt = null; interrupted = true
  }
  if (interrupted) await writeFile(join(root, 'evaluation.json'), JSON.stringify(savedState, null, 2))
} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
const store = await FileStore.load(join(root, 'evaluation.json'))
await store.admit(await read(join(root, 'pending-existing.json')))
if ((await store.state()).status === 'running') await store.control('stop')
// Only null results are processed, including on restart. Prior exclusions are never retried here.
await store.retestAffected(new Set<string>())
const state = await store.control('resume')
let events: unknown[] = []
try { events = await read(join(root, 'requests.json')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
const writes: Promise<unknown>[] = []
const network = new Network(async (url: string, init: unknown, options: unknown) => {
  const host = new URL(url).hostname
  if (SOURCES.includes(url) || /(?:^|\.)(?:mahshar\.xyz|mahshar\.vercel\.app|supabase\.co|arc\.io|arc\.network)$/.test(host)) {
    throw new Error('discovery_application_or_chain_request_forbidden')
  }
  return safeOutboundFetch(url, init, options)
}, { ...(await read(join(base, 'evaluation.json'))).state.cooldowns, ...state.cooldowns },
  (event: unknown) => events.push(event), (page: Page) => {
    const key = digest(page.url)
    const file = join(root, 'pages', key + '-' + page.sha256 + '.json')
    writes.push(writeFile(file, JSON.stringify(page), { mode: 0o600 }).then(() => {
      paths.set(key, [...(paths.get(key) ?? []), file])
    }))
  }, async () => !stopping)
const reuse = Object.create(network)
let cachedDocuments = 0, cachedFunctionalProofs = 0
reuse.page = async (url: string, fresh = false) => {
  if (!safeReadUrl(url)) return network.page(url, fresh)
  const page = await saved(url)
  if (page && (!fresh || priorSuccess.has(page.url + '#' + page.sha256))) {
    if (fresh) cachedFunctionalProofs++; else cachedDocuments++
    return page
  }
  return network.page(url, fresh)
}
let completed = (await store.candidates()).filter(row => row.result).length
let assigned = 0
let pendingClaims: Awaited<ReturnType<typeof store.claim>> = []
let claimLock: Promise<unknown> = Promise.resolve()
function nextClaim() {
  const next = claimLock.then(async () => {
    if (assigned >= 50 || stopping) return undefined
    if (!pendingClaims.length) pendingClaims = await store.claim(state.generation)
    const row = pendingClaims.shift()
    if (row) assigned++
    return row
  })
  claimLock = next.then(() => {}, () => {})
  return next
}
let checkpoint: Promise<unknown> = Promise.resolve()
async function drain() {
  for (;;) {
    if (stopping) { await store.control('stop'); break }
    const row = await nextClaim()
    if (!row) break
      const result = await evaluate(row.lead, reuse)
      if (result.endpoint && result.technical === 'PASSED') {
        const proof = result.tests.find((t: { url: string; status: number }) => t.url === result.endpoint && t.status === 200)
        const previousDate = proof && priorSuccess.get(proof.url + '#' + proof.sha256)
        if (previousDate) result.lastSuccess = previousDate
      }
      // A completed checkpoint must not outlive its underlying response evidence.
      await Promise.all(writes)
      await store.save(row, result)
      completed++
      console.log(JSON.stringify({ completed, name: row.lead.name, technical: result.technical, permission: result.permission, reason: result.reason }))
    checkpoint = checkpoint.then(async () => {
      await store.finish(state.generation, network.pauses)
      await persist(join(root, 'requests.json'), events)
      await persist(join(root, 'progress.json'), { completed, total: (await store.candidates()).length, requests: events.length, cachedDocuments, cachedFunctionalProofs })
    })
    await checkpoint
  }
}
try {
  // Bounded globally; Network still serializes each origin. Slow docs do not hold a batch.
  const workers = await Promise.allSettled(Array.from({ length: 18 }, () => drain()))
  const failed = workers.find(worker => worker.status === 'rejected')
  if (failed?.status === 'rejected') throw failed.reason
  await store.finish(state.generation, network.pauses)
} finally {
  await Promise.all(writes)
  await persist(join(root, 'requests.json'), events)
  await unlink(join(root, 'processing.lock'))
}

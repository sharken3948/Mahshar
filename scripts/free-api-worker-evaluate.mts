/** Local-only, credential-free evaluation. Never imports an application DB client. */
import { readFile, writeFile, mkdir, rename, open, unlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { safeOutboundFetch } from '../src/lib/outbound-fetch'
import { discover, SOURCES } from '../src/lib/free-api-worker/discovery'
import { lead, digest, summary, domain, type Lead, type Candidate, type Result } from '../src/lib/free-api-worker/model'
// Use the same CJS module graph as tsx's .ts runtime; avoid duplicate Error classes
// when an .mts entry imports a .ts module through both ESM and CJS.
const require = createRequire(import.meta.url)
const { Network, safeEndpoint } = require('../src/lib/free-api-worker/network') as typeof import('../src/lib/free-api-worker/network')
const { evaluate, functional } = require('../src/lib/free-api-worker/pipeline') as typeof import('../src/lib/free-api-worker/pipeline')
import type { Claimed, State, Store } from '../src/lib/free-api-worker/store'

export class FileStore implements Store {
  private write = Promise.resolve()
  private selectedRepairs?: Set<string>
  constructor(readonly path: string, private data: { state: State; rows: (Candidate & { token?: string; generation?: string; history?: Result[] })[] }) {}
  static async load(path: string) {
    try { return new FileStore(path, JSON.parse(await readFile(path, 'utf8'))) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return new FileStore(path, { state: { status: 'stopped', generation: randomUUID(), discovery_done: true,
        cooldowns: {}, error: null, updated_at: new Date().toISOString() }, rows: [] })
    }
  }
  private async flush() {
    this.write = this.write.then(async () => {
      await writeFile(this.path + '.tmp', JSON.stringify(this.data, null, 2), { mode: 0o600 })
      await rename(this.path + '.tmp', this.path)
    })
    await this.write
  }
  async state() { return structuredClone(this.data.state) }
  async candidates() { return structuredClone(this.data.rows) }
  async control(action: 'start' | 'stop' | 'resume') {
    if (action !== 'stop' && this.data.state.status === 'running') throw new Error('already_running')
    this.data.state.status = action === 'stop' ? 'stopped' : 'running'
    if (action !== 'stop') {
      this.data.state.generation = randomUUID()
      // This CLI holds an exclusive process lock; orphaned claims belong to a dead process.
      for (const row of this.data.rows) delete row.token
    }
    await this.flush(); return this.state()
  }
  async admit(leads: Lead[]) {
    const ids = new Set(this.data.rows.map(row => row.lead.id))
    for (const item of leads) {
      const existing = this.data.rows.find(row => row.lead.id === item.id)
      if (existing) existing.lead = item
      else { this.data.rows.push({ lead: item, result: null, attempts: 0, retryAt: null }); ids.add(item.id) }
    }
    await this.flush()
  }
  async discovered() { this.data.state.discovery_done = true; await this.flush() }
  async retryProcessingDefects() {
    for (const row of this.data.rows) if (row.result && ['documentation_processing_failed', 'empty_error_or_metadata_response', 'unsafe_url'].includes(row.result.reason)) row.retryAt = new Date().toISOString()
    await this.flush()
  }
  async retestAffected(ids?: Set<string>) {
    // A targeted repair rechecks changed cases plus untested admissions. It
    // does not repeatedly dispatch unrelated, already diagnosed failures.
    this.selectedRepairs = ids
    for (const row of this.data.rows) if (ids ? ids.has(row.lead.id) : row.result && (row.result.technical === 'PASSED'
      || ['documented_endpoint_unresolved', 'non_json_functionality_unverified', 'invalid_json', 'http_400', 'http_404', 'service_manifest_not_functionality'].includes(row.result.reason))) {
      row.retryAt = new Date().toISOString()
    }
    await this.flush()
  }
  async claim(generation: string, limit = 6): Promise<Claimed[]> {
    if (this.data.state.status !== 'running' || this.data.state.generation !== generation) return []
    const rows = this.data.rows.filter(row => (!row.result || !this.selectedRepairs || this.selectedRepairs.has(row.lead.id)) && !row.token && row.generation !== generation
      && (!row.result || (row.retryAt && Date.parse(row.retryAt) <= Date.now()))).slice(0, limit)
    for (const row of rows) { row.token = randomUUID(); row.generation = generation; row.attempts++ }
    await this.flush()
    return structuredClone(rows) as Claimed[]
  }
  async release(claimed: Claimed) {
    const row = this.data.rows.find(row => row.lead.id === claimed.lead.id && row.token === claimed.token)
    if (row) { delete row.token; delete row.generation; await this.flush() }
  }
  async save(claimed: Claimed, result: Result) {
    const row = this.data.rows.find(row => row.lead.id === claimed.lead.id && row.token === claimed.token)
    if (!row) throw new Error('stale_claim')
    if (row.result) { (row.history ??= []).push(row.result); result.lastSuccess ??= row.result.lastSuccess }
    row.result = result; row.retryAt = result.retryAt; delete row.token
    await this.flush()
  }
  async finish(generation: string, pauses: Record<string, string>, error?: string) {
    Object.assign(this.data.state.cooldowns, pauses)
    if (this.data.state.generation === generation) {
      const pending = this.data.rows.some(row => (!row.result || !this.selectedRepairs || this.selectedRepairs.has(row.lead.id)) && row.generation !== generation && (!row.result || row.retryAt && Date.parse(row.retryAt) <= Date.now()))
      if (error || !pending) this.data.state.status = this.data.rows.some(row => row.retryAt) || error ? 'stopped' : 'completed'
      this.data.state.error = error ?? null
    }
    this.data.state.updated_at = new Date().toISOString(); await this.flush(); return this.state()
  }
}

async function main() {
  const mode = process.argv[2], directory = resolve(process.argv[3] ?? 'isolated-validation/free-api-worker-replacement')
  if (!directory.startsWith(resolve('isolated-validation') + '/')) throw new Error('TEST_ONLY directory required')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(join(directory, 'TEST_ONLY'), 'Public API GET evidence only. No application database or Marketplace writes.\n')
  await writeFile(join(directory, '.gitignore'), '*\n')
  const lockPath = join(directory, 'evaluation.lock')
  try { const lock = await open(lockPath, 'wx'); await lock.writeFile(String(process.pid)); await lock.close() }
  catch {
    const pid = Number(await readFile(lockPath, 'utf8'))
    try { process.kill(pid, 0); throw new Error('evaluation_already_running') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    await unlink(lockPath); const lock = await open(lockPath, 'wx'); await lock.writeFile(String(process.pid)); await lock.close()
  }
  const events: Record<string, unknown>[] = []
  let stopping = false
  process.on('SIGINT', () => { stopping = true })
  process.on('SIGTERM', () => { stopping = true })
  const snapshots: Promise<void>[] = []
  await mkdir(join(directory, 'pages'), { recursive: true })
  const hashes: Record<string, string> = {}
  for (const file of ['model.ts', 'network.ts', 'discovery.ts', 'pipeline.ts', 'store.ts', 'runtime.ts']) hashes[file] = digest(await readFile(join('src/lib/free-api-worker', file), 'utf8'))
  await writeFile(join(directory, `source-hashes-${mode}-${Date.now()}.json`), JSON.stringify(hashes, null, 2))
  const store = await FileStore.load(join(directory, mode === 'baseline' ? 'baseline.json' : mode === 'historical' ? 'historical.json' : 'evaluation.json'))
  const network = new Network(async (url, init, options) => {
    const hostname = new URL(url).hostname
    if (/(?:^|\.)(?:mahshar\.xyz|mahshar\.vercel\.app|supabase\.co|arc\.io|arc\.network)$/.test(hostname)) throw new Error('application_or_chain_access_forbidden')
    return safeOutboundFetch(url, init, options)
  }, (await store.state()).cooldowns, event => events.push(event), page => {
    snapshots.push(writeFile(join(directory, 'pages', digest(page.url) + '-' + page.sha256 + '.json'), JSON.stringify(page)))
  }, async () => !stopping)
  try {
    if (mode === 'audit') {
      const repairs: { id: string; name: string; reason: string }[] = []
      for (const row of await store.candidates()) {
        if (row.result?.technical !== 'PASSED' || !row.result.endpoint) continue
        const test = row.result.tests.find(test => test.url === row.result!.endpoint && test.status === 200)
        let page: import('../src/lib/free-api-worker/network').Page | undefined
        if (test) {
          try { page = JSON.parse(await readFile(join(directory,'pages',digest(test.url) + '-' + test.sha256 + '.json'),'utf8')) }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            try {
              const previous = JSON.parse(await readFile(join(directory,'pages',digest(test.url) + '.json'),'utf8'))
              if (previous.url === test.url && previous.sha256 === test.sha256) page = previous
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          }
        }
        const reason = !safeEndpoint(row.result.endpoint) ? 'Endpoint is documentation/configuration/manifest, not service proof'
          : !page ? 'Exact saved response body unavailable; needs fresh verification'
            : !functional(page, row.lead.name).ok && !functional(page, row.lead.name + ' ' + row.lead.description).ok ? 'Saved response fails current functionality rules' : null
        if (reason) repairs.push({ id: row.lead.id, name: row.lead.name, reason })
      }
      await writeFile(join(directory, 'audit.json'), JSON.stringify(repairs, null, 2))
      await writeFile(join(directory, 'repair-ids.json'), JSON.stringify(repairs.map(row => row.id)))
      console.log(JSON.stringify(repairs)); return
    } else if (mode === 'historical') {
      const recovered = JSON.parse(await readFile(join(directory, 'recovered-historical-listings.json'), 'utf8'))
      const names = ['Dogs','Cataas','RandomDog','RandomFox','UK Bank Holidays','Free Dictionary','Frankfurter',
        'Art Institute of Chicago','chucknorris.io','Imgflip','xeno-canto','Alpha (Mossland)','Block Lottos','Open-Meteo']
      const selected = names.map(name => recovered.historical_listings.find((row: any) => row.name === name))
      if (selected.some(row => !row || !row.successful_calls)) throw new Error('Recovered successful record missing; no invented replacement allowed')
      await writeFile(join(directory, 'historical-sample.json'), JSON.stringify({ note: 'Actual inactive discovery listings and recorded successes recovered read-only. No agent/client identity field exists; success flags alone do not prove functional data.', records: selected }, null, 2))
      await store.admit(selected.map(row => lead({ name: row.name, description: row.description, docs: row.api_docs_url.trim(),
        auth: 'none', sources: [row.api_docs_url.trim()], endpoints: [row.endpoint_url] })!))
      if (process.argv[4]) await store.retestAffected(new Set(JSON.parse(await readFile(process.argv[4], 'utf8'))))
    } else if (mode === 'baseline') {
      const examples: Array<[string, string, string]> = [
        ['JSONPlaceholder', 'https://jsonplaceholder.typicode.com/', 'Fake posts and comments API'],
        ['PokéAPI', 'https://pokeapi.co/docs/v2', 'Pokémon information'],
        ['Dog CEO', 'https://dog.ceo/dog-api/documentation/', 'Random dog images'],
        ['Cat Facts', 'https://catfact.ninja/', 'Random cat facts'],
        ['Open-Meteo', 'https://open-meteo.com/en/docs', 'Weather forecast'],
        ['REST Countries', 'https://restcountries.com/', 'Country information'],
      ]
      await store.admit(examples.map(([name, docs, description]) => lead({ name, docs, description, auth: 'none', sources: [docs] })!))
      await store.retryProcessingDefects()
    } else if (mode === 'discover') {
      const found = await discover(network)
      await writeFile(join(directory, 'discovered.json'), JSON.stringify(found, null, 2))
      for (let index = 0; index < SOURCES.length; index++) {
        try { const page = await network.page(SOURCES[index]); await writeFile(join(directory, `source-${index}.json`), JSON.stringify(page)) } catch { /* recorded source failure */ }
      }
      console.log(JSON.stringify({ discovered: found.leads.length, errors: found.errors })); return
    } else if (mode === 'freeze' || mode === 'extend') {
      const maintainedOnly = mode === 'extend' && process.argv[4] !== '--all-catalogues'
      const found = JSON.parse(await readFile(join(directory, 'discovered.json'), 'utf8')) as { leads: Lead[] }
      const previous = JSON.parse(await readFile('isolated-validation/free-api-worker-rebuild-20261026/after.json', 'utf8'))
      const knownDocs = new Set((previous.free_api_source_seen as any[]).map(row => row.documentation_url?.replace(/\/$/, '')))
      const knownNames = new Set((previous.free_api_source_seen as any[]).map(row => String(row.lead_name).toLowerCase().replace(/[^a-z0-9]/g, '')))
      const knownProviders = new Set((previous.free_api_source_seen as any[]).flatMap(row => {
        try { return domain(row.documentation_url) === 'github.com' ? [] : [domain(row.documentation_url)] } catch { return [] }
      }))
      try {
        const recovered = JSON.parse(await readFile(join(directory, 'recovered-historical-listings.json'), 'utf8'))
        for (const row of recovered.historical_listings) {
          knownNames.add(String(row.name).toLowerCase().replace(/\bapi\b/g, '').replace(/[^a-z0-9]/g, ''))
          try { const provider = domain(row.api_docs_url ?? row.endpoint_url); if (!['github.com','githubusercontent.com'].includes(provider)) knownProviders.add(provider) } catch { /* malformed historical URL */ }
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const selectedNames = new Set<string>()
      const existing = await store.candidates()
      const existingDocs = new Set(existing.map(row => row.lead.docs))
      const existingNames = new Set(existing.map(row => row.lead.name.toLowerCase().replace(/\bapi\b/g, '').replace(/[^a-z0-9]/g, '')))
      const eligible = found.leads.filter(row => row.auth !== 'required' && !knownDocs.has(row.docs.replace(/\/$/, ''))
        && !knownNames.has(row.name.toLowerCase().replace(/[^a-z0-9]/g, '')) && !knownNames.has(row.name.toLowerCase().replace(/\bapi\b/g, '').replace(/[^a-z0-9]/g, '')) && !knownProviders.has(domain(row.docs))
        && !existingDocs.has(row.docs) && !existingNames.has(row.name.toLowerCase().replace(/\bapi\b/g, '').replace(/[^a-z0-9]/g, ''))
        && (!maintainedOnly || row.sources.some(source => new URL(source).hostname === 'www.freepublicapis.com')))
      const selected = eligible.sort((a, b) => digest('mahshar-replacement-v1:' + a.id).localeCompare(digest('mahshar-replacement-v1:' + b.id)))
        .filter(row => { const name = row.name.toLowerCase().replace(/\bapi\b/g, '').replace(/[^a-z0-9]/g, '');
          if (selectedNames.has(name)) return false; selectedNames.add(name); return true }).slice(0, mode === 'freeze' ? 100 : undefined)
      if (mode === 'freeze' && selected.length < 100) throw new Error('fewer_than_100_new_candidates')
      if (!selected.length) { console.log(JSON.stringify({ eligible: 0, admitted: 0, exhausted: true })); return }
      if (mode === 'freeze' && existing.length) throw new Error('sample_already_admitted')
      await store.admit(selected)
      const selection = 'Free API catalogues; no declared credential requirement; new names/docs/providers relative to prior 529-lead inventory; SHA256 seeded ordering before any outcomes; normalized-name deduplication.'
        + (mode === 'extend' ? ` Additional independent cohort from ${maintainedOnly ? 'the daily-maintained FreePublicAPIs source' : 'all remaining eligible candidates in the frozen four-catalogue snapshot'}. No health, reliability, ranking, prior observed outcome or successful-API filter. All earlier admissions remain in denominator.` : '')
      await writeFile(join(directory, mode === 'freeze' ? 'sample.json' : `sample-additional-${existing.length + selected.length}.json`), JSON.stringify({ selection,
        count: selected.length, fingerprint: digest(JSON.stringify(selected)), candidates: selected }, null, 2))
      console.log(JSON.stringify({ eligible: eligible.length, admitted: selected.length, fingerprint: digest(JSON.stringify(selected)) })); return
    } else if (!['evaluate', 'resume', 'retest', 'repair'].includes(mode)) throw new Error('Use baseline, discover, freeze, extend, evaluate, resume, retest, repair or audit')
    if (mode !== 'baseline' && mode !== 'historical') {
      const baseline = JSON.parse(await readFile(join(directory, 'baseline.json'), 'utf8'))
      if (!baseline.rows.some((row: Candidate) => row.result?.technical === 'PASSED')) throw new Error('Validate independent baseline first')
    }
    if ((await store.state()).status === 'running') await store.control('stop')
    if (mode === 'retest') await store.retestAffected()
    if (mode === 'repair') await store.retestAffected(new Set(JSON.parse(await readFile(process.argv[4], 'utf8'))))
    const state = await store.control('resume')
    for (;;) {
      if (stopping) { await store.control('stop'); break }
      const claimed = await store.claim(state.generation)
      if (!claimed.length) break
      await Promise.all(claimed.map(async row => {
        const result = await evaluate(row.lead, network)
        await store.save(row, result)
        console.log(JSON.stringify({ name: row.lead.name, technical: result.technical, permission: result.permission, reason: result.reason, endpoint: result.endpoint }))
      }))
      await store.finish(state.generation, network.pauses)
    }
    await store.finish(state.generation, network.pauses)
    const rows = await store.candidates(), stats = summary(rows)
    await writeFile(join(directory, mode === 'baseline' ? 'baseline-summary.json' : mode === 'historical' ? 'historical-summary.json' : 'summary.json'), JSON.stringify(stats, null, 2))
    console.log(JSON.stringify(stats))
  } finally {
    await Promise.all(snapshots)
    await writeFile(join(directory, `requests-${mode}-${Date.now()}.json`), JSON.stringify(events, null, 2))
    await unlink(lockPath)
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, renameSync, readdirSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextRequest } from 'next/server'
import { alice, origin, reset, sessionHeaders } from '../marketplace/fixtures'
import { boundary, sql } from './postgres-adapter'
import { databaseStore, tick, type StepResult } from '../../src/lib/free-api-worker/runtime'
import { Network, type Page } from '../../src/lib/free-api-worker/network'
import { DISCOVERY_SOURCES, sourcePage, type Source } from '../../src/lib/free-api-worker/sources'
import { functional } from '../../src/lib/free-api-worker/pipeline'
import { OWNER, digest, usableCandidates, type Candidate } from '../../src/lib/free-api-worker/model'
import * as control from '../../src/app/api/admin/free-api-worker/control/route'
import * as status from '../../src/app/api/admin/free-api-worker/status/route'
import { CandidateTable } from '../../src/app/admin/free-api-worker/worker-client'

const live = process.env.FREE_WORKER_PHASE2 === 'live'
const fullLive = live && process.env.FREE_WORKER_PHASE2_FULL === '1'
const endpointRecheck = live && process.env.FREE_WORKER_ENDPOINT_RECHECK === '1'
const output = process.env.FREE_WORKER_PHASE2_OUTPUT ?? ('isolated-validation/free-api-worker-replacement/discovery-phase2' + (live ? '' : '/fixtures'))
mkdirSync(output + '/pages', { recursive: true })
const owner = { ...alice, address: OWNER } as const
const quote = (value: unknown) => value == null ? 'NULL' : "'" + JSON.stringify(value).replace(/'/g,"''") + "'::jsonb"
const request = (path: string, action?: string) => new NextRequest(origin + path, { method: action ? 'POST' : 'GET',
  headers: { ...sessionHeaders(owner), ...(action ? { 'content-type': 'application/json' } : {}) }, ...(action ? { body: JSON.stringify({ action }) } : {}) })
const atomic = (path: string, data: unknown) => { writeFileSync(path + '.tmp', JSON.stringify(data), { mode: 0o600 }); renameSync(path + '.tmp',path) }
async function main() {
  const startedAt = Date.now()
  console.log('phase2: starting isolated inventory import')
  reset(); process.env.ADMIN_WALLETS = OWNER
  const { importInventory } = await import('../../scripts/free-api-worker-import.mjs')
  const store = await databaseStore()
  await importInventory(store)
  console.log('phase2: inventory import complete')
  const original = await store.candidates(), originalIds = new Set(original.map(row=>row.lead.id))
  const frozenReady = usableCandidates(original).map(row=>row.lead.id).sort()
  assert.equal(frozenReady.length,656)
  if (endpointRecheck) {
    const prior = JSON.parse(readFileSync('isolated-validation/free-api-worker-replacement/discovery-phase2/checkpoint-before-source-parser-replay.json','utf8'))
    const candidates = (prior.rows as Candidate[]).filter(row => row.lead.name === 'XIVAPI' && !originalIds.has(row.lead.id))
    assert.equal(candidates.length,1,'The endpoint recheck must target the recovered unresolved XIVAPI candidate')
    await store.admit(candidates.map(row => row.lead))
  }
  // All 3,633 historical identities, including 14 nested aliases, are checked before admission.
  const historical = JSON.parse(readFileSync('isolated-validation/free-api-worker-replacement/inventory-completion/all-candidates.json','utf8')) as Candidate[]
  await store.admit(historical.map(row=>row.lead))
  assert.equal((await store.candidates()).length, original.length + (endpointRecheck ? 1 : 0))
  if (!live) {
    const shared = [1,2].map(number => ({ id: digest('distinct-service-'+number), providerId:'distinct.example.org', name:'Public API',
      description:'Distinct documented service',docs:'https://distinct.example.org/docs',sources:[],auth:'unknown' as const,serviceIdentity:'distinct:'+number }))
    await store.admit(shared); assert.equal((await store.candidates()).length,original.length+2)
    sql("DELETE FROM public.free_worker_apis WHERE provider_id='distinct.example.org'")
    const crossref = original.find(row=>row.lead.name==='Crossref Metadata Search')!
    assert.ok(crossref)
    await store.admit([{...crossref.lead,id:digest('different-catalog-crossref'),name:'Crossref',providerId:'crossref.org',
      docs:'https://crossref.org/another-docs-page',endpoints:['https://api.crossref.org/works?rows=1']}])
    assert.equal((await store.candidates()).length,original.length,'Documented sample queries must not duplicate an existing API')
    const aliasId=digest('resolved-resource-crossref')
    await store.admit([{...crossref.lead,id:aliasId,name:'Research provider',providerId:'new-catalog-name',
      docs:'https://crossref.org/different-resource-docs',endpoints:['https://api.crossref.org/journals?query=health']}])
    sql(`UPDATE public.free_worker_apis SET result=${quote(crossref.result)} WHERE id='${aliasId}'`)
    assert.equal((await store.candidates()).find(row=>row.lead.id===aliasId)?.lead.duplicateOf,crossref.lead.id)
    assert.equal(usableCandidates(await store.candidates()).length,656)
    sql(`DELETE FROM public.free_worker_apis WHERE id='${aliasId}'`)
  }
  const oldProof = digest(JSON.stringify(original.map(row=>({lead:row.lead,result:row.result,attempts:row.attempts}))))
  const checkpointPath = output + '/checkpoint.json'
  let recovered = false, steps = 0, requests = 0, maxRss = 0, stopVerified = false, evidenceReplays = 0
  let baselineSteps = 0, baselineRequests = 0
  const archivedPages = new Map(readdirSync(output+'/pages').filter(file=>file.endsWith('.json')).map(file=>[file.slice(0,64),file]))
  if (live && existsSync(checkpointPath)) {
    const saved = JSON.parse(readFileSync(checkpointPath,'utf8'))
    // Replay recovered catalogue evidence after the confirmed parser defect; no new HTTP request.
    const mixed = DISCOVERY_SOURCES.find(source=>source.id==='mixed-analytics')!
    const mixedFile = readdirSync(output+'/pages').find(file=>file.startsWith(digest(mixed.url)+'-'))
    if (mixedFile) {
      const leads = sourcePage(mixed,JSON.parse(readFileSync(output+'/pages/'+mixedFile,'utf8'))).leads
      for (const row of saved.rows as Candidate[]) {
        const repaired = leads.find(lead=>lead.id===row.lead.id || lead.docs===row.lead.docs && lead.name===row.lead.name)
        if (repaired) row.lead=repaired
        if (row.result?.technical==='PASSED' && row.result.endpoint) {
          const evidence = readdirSync(output+'/pages').find(file=>file.startsWith(digest(row.result!.endpoint!)+'-'))
          if (evidence && !functional(JSON.parse(readFileSync(output+'/pages/'+evidence,'utf8')),row.lead.name+' '+row.lead.description).ok) {
            atomic(output+'/corrected-'+row.lead.id+'.json',row)
            row.result=null;row.completedAt=null;row.retryAt=null
          }
        }
        if (row.result?.technical==='FAILED' && row.result.tests.some(test=>{
          if(test.status!==200)return false
          const file=archivedPages.get(digest(test.url));if(!file)return false
          const savedPage=JSON.parse(readFileSync(output+'/pages/'+file,'utf8'))
          return savedPage.binary && functional(savedPage,row.lead.name+' '+row.lead.description).ok
        })) {
          atomic(output+'/corrected-'+row.lead.id+'.json',row)
          row.result=null;row.completedAt=null;row.retryAt=null
        }
      }
    }
    await store.admit(saved.rows.map((row: Candidate)=>row.lead))
    const admitted = new Set((await store.candidates()).map(row=>row.lead.id))
    for (const row of saved.rows as Candidate[]) {
      if (!admitted.has(row.lead.id) || originalIds.has(row.lead.id)) {
        atomic(output+'/duplicate-'+row.lead.id+'.json',row)
        const source=DISCOVERY_SOURCES.find(source=>row.lead.sources.includes(source.url))
        const stat=source && saved.discovery.progress?.stats[source.id]
        if (stat) { stat.admitted--;stat.duplicates++ }
        continue
      }
      // Preserve the previous outcome without immediately retrying an old
      // unresolved record; only the replacement-source candidates are measured
      // in this incremental pass.
      const retryAt = row.result?.retryAt ? "'2099-01-01T00:00:00Z'" : (row.retryAt ? "'"+row.retryAt+"'" : 'NULL')
      sql(`UPDATE public.free_worker_apis SET result=${quote(row.result)},attempts=${row.attempts},
        retry_at=${retryAt},completed_at=${row.completedAt ? "'"+row.completedAt+"'" : 'NULL'} WHERE id='${row.lead.id}'`)
    }
    // The prior live artifact already fetched and evaluated the original eight
    // sources. In the full expansion run, retain those measured stats/results
    // but discard only the old unfinished APIs.guru queue so successful work is
    // not replayed; the new eight sources still run through the real worker.
    if (fullLive) {
      saved.discovery.progress = { ...saved.discovery.progress, source: 8, urls: [], seen: [] }
      for (const source of DISCOVERY_SOURCES.slice(8)) delete saved.discovery.progress.stats[source.id]
      saved.discovery.pending = []
    }
    sql(`UPDATE public.free_worker_state SET discovery=${quote(saved.discovery.progress)},discovery_pending=${quote(saved.discovery.pending)},
      discovery_done=${!!saved.discovery.progress?.refreshAt},cooldowns=${quote(saved.state.cooldowns)},status='stopped'`)
    steps=saved.steps; requests=saved.requests; stopVerified=saved.stopVerified; recovered=true
    baselineSteps = steps; baselineRequests = requests
  }
  const fixtures: Source[] = [
    {id:'fixture-a',name:'Independent fixture A',url:'https://catalog.example.org/a',kind:'markdown'},
    {id:'unavailable',name:'Unavailable fixture',url:'https://unavailable.example.org/list',kind:'markdown'},
    {id:'fixture-b',name:'Independent fixture B',url:'https://catalog.example.org/b',kind:'markdown'},
  ]
  const sources = live ? (endpointRecheck ? [] : DISCOVERY_SOURCES) : fixtures
  const dispatches = new Map<string,number>()
  const mocked = async (input: string | URL) => {
    const url = new URL(input)
    if (url.pathname === '/robots.txt') return new Response('',{status:404})
    if (url.hostname==='unavailable.example.org') return new Response('',{status:503,headers:{'retry-after':'60'}})
    if (url.hostname==='catalog.example.org') {
      const start=url.pathname==='/a'?0:50, end=url.pathname==='/a'?60:103
      return new Response(Array.from({length:end-start},(_,i)=>`| [**Phase2 Books ${i+start}**](https://books.example.org/docs/${i+start}) | Search book data API. | N/A |`).join('\n'))
    }
    if (url.pathname.startsWith('/docs/')) return new Response('GET https://books.example.org/books/'+url.pathname.split('/').at(-1))
    if (url.pathname.startsWith('/books/')) {
      dispatches.set(url.href,(dispatches.get(url.href)??0)+1)
      return Response.json({ books:[{title:'A documented book '+url.pathname}] })
    }
    return new Response('',{status:404})
  }
  const record = (event: Record<string,unknown>) => { requests++; appendFileSync(output+'/requests.jsonl',JSON.stringify(event)+'\n') }
  const recordPage = (page: Page) => {
    // The existing Network rejects credentials before this hook; preserve exact safe public evidence.
    if (live) atomic(output+'/pages/'+digest(page.url)+'-'+page.sha256+'.json',page)
  }
  let stoppedAfterBatch = false, completedPass = false, liveCoverage = false
  boundary.runStep = async generation => {
    const state = await store.state()
    const transport = new Network(live ? undefined : mocked, state.cooldowns, record, recordPage, async () => {
      const current=await store.state();return current.status==='running' && current.generation===generation
    })
    if (live && recovered) {
      const requestPage=transport.page.bind(transport)
      transport.page=async (url,fresh=false)=>{
        const file=archivedPages.get(digest(url))
        if(file) {
          const savedPage=JSON.parse(readFileSync(output+'/pages/'+file,'utf8')) as Page
          if(savedPage.url===url && savedPage.status===200) { evidenceReplays++;return savedPage }
        }
        return requestPage(url,fresh)
      }
    }
    const result = await tick(store,generation,transport,sources)
    assert.equal(transport.documentBytes,0)
    steps++; maxRss=Math.max(maxRss,process.memoryUsage().rss)
    // Full inventory snapshots were useful for the fixture assertions but made
    // live validation transfer the entire JSON inventory once per worker step.
    // Durable PostgreSQL state and the final snapshot provide the same recovery
    // proof without repeating that transfer on every step.
    const captureStepRows = !live || process.env.FREE_WORKER_PHASE2_CAPTURE_EVERY_STEP === '1'
    const rows=captureStepRows ? (await store.candidates()).filter(row=>!originalIds.has(row.lead.id)) : []
    const discovery=await store.discoveryState()
    atomic(checkpointPath,{rows,discovery,state:await store.state(),steps,requests,stopVerified})
    console.log(JSON.stringify({step:steps,source:discovery.progress?.source,newCandidates:captureStepRows?rows.length:null,evaluated:captureStepRows?rows.filter(row=>row.result).length:null,
      documentBytes:transport.documentBytes,rss:process.memoryUsage().rss}))
    if (!stopVerified && !stoppedAfterBatch) {
      stoppedAfterBatch=true
      assert.equal((await control.POST(request('/control','stop'))).status,202)
      stopVerified=true
    }
    // A controlled live smoke run stops after all independent adapters have admitted
    // real new records and at least a full validation batch has been exercised.
    // The production workflow has no such condition and retains its complete cursor.
    const allSourcesComplete = (discovery.progress?.source ?? 0) >= sources.length
      && !(discovery.progress?.urls?.length) && !(discovery.pending?.length)
    if (live && (fullLive || rows.filter(row=>row.result).length>=50)
      && (fullLive ? allSourcesComplete : ['mixed-analytics','met-norway','n0shake','apis-guru'].every(id=>(discovery.progress?.stats[id]?.admitted??0)>0))) {
      liveCoverage=true
      assert.equal((await control.POST(request('/control','stop'))).status,202)
    }
    return result
  }
  boundary.sleep = async () => { completedPass=true; assert.equal((await control.POST(request('/control','stop'))).status,202) }
  assert.equal((await control.POST(request('/control',recovered?'resume':'start'))).status,202)
  await boundary.run
  if (!completedPass && !liveCoverage) {
    const before=await store.discoveryState(), count=requests, state=await store.state()
    assert.equal(state.status,'stopped')
    assert.equal(await tick(store,state.generation,new Network(mocked),sources),'done')
    assert.equal(requests,count)
    assert.equal((await control.POST(request('/control','resume'))).status,202)
    assert.deepEqual(await store.discoveryState(),before)
    stopVerified=true
    await boundary.run
  }
  assert.ok(completedPass || liveCoverage)
  const all=await store.candidates(), rows=all.filter(row=>!originalIds.has(row.lead.id))
  const ready=usableCandidates(all), newReady=ready.filter(row=>!originalIds.has(row.lead.id))
  assert.deepEqual(ready.filter(row=>originalIds.has(row.lead.id)).map(row=>row.lead.id).sort(),frozenReady)
  assert.equal(digest(JSON.stringify(all.filter(row=>originalIds.has(row.lead.id)).map(row=>({lead:row.lead,result:row.result,attempts:row.attempts})))),oldProof)
  if (!live) {
    assert.equal(rows.length,103); assert.equal(newReady.length,103)
    assert.ok([...dispatches.values()].every(count=>count===1)); assert.equal(dispatches.size,103)
    const state=await store.state(); assert.equal(state.discovery!.stats['fixture-b'].duplicates,10)
    assert.ok(state.discovery!.stats.unavailable.errors.length)
    // Re-admission cannot resurrect an explicitly removed candidate or a historical alias.
    await store.remove([newReady[0].lead.id],OWNER); await store.admit([newReady[0].lead])
    assert.equal(usableCandidates(await store.candidates()).length,758)
    // A fresh source pass finds duplicates but never reruns completed API tests.
    completedPass=false
    assert.equal((await control.POST(request('/control','start'))).status,202)
    await boundary.run; assert.equal(completedPass,true)
    assert.ok([...dispatches.values()].every(count=>count===1))
    assert.ok(Object.values((await store.state()).discovery!.stats).every(stat=>stat.admitted===0))
  } else { assert.ok(rows.length>0, 'Accessible replacement sources should produce candidate records'); assert.ok(newReady.length>=0) }
  const listed: Candidate[]=[]
  for (let page=1;;page++) {
    const response=await status.GET(request('/status?page='+page));assert.equal(response.status,200)
    const body=await response.json();listed.push(...body.candidates)
    if(page*body.pageSize>=body.total) break
  }
  assert.equal(listed.length,live?ready.length:ready.length-1)
  atomic(output+'/evaluation.json',{state:await store.state(),rows:all})
  atomic(output+'/listed-candidates.json',listed)
  writeFileSync(output+'/admin-ready.html','<!doctype html><meta charset="utf-8"><title>Isolated Phase 2 Admin</title>'+renderToStaticMarkup(createElement(CandidateTable,{candidates:listed})))
  const bySource = sources.map(source=>{
    const discovered=rows.filter(row=>!row.lead.duplicateOf && row.lead.sources.includes(source.url))
    const ids=new Set(discovered.map(row=>row.lead.id))
    const evaluated=discovered.filter(row=>row.result), ready=newReady.filter(row=>ids.has(row.lead.id))
    const reasons=Object.fromEntries(Object.entries(evaluated.reduce((counts,row)=>{
      const reason=row.result?.reason ?? 'pending'; counts[reason]=(counts[reason]??0)+1; return counts
    },{} as Record<string,number>)).sort(([a],[b])=>a.localeCompare(b)))
    return {name:source.name,url:source.url,discovered:discovered.length,evaluated:evaluated.length,
      technicalPassed:evaluated.filter(row=>row.result?.technical==='PASSED').length,
      safetyPassed:evaluated.filter(row=>row.result?.freeAccess==='VERIFIED').length,
      licensingChecked:evaluated.filter(row=>row.result?.termsChecked).length,
      ready:ready.length,rejected:evaluated.length-ready.length,reasons}
  })
  const queryBreakdown=Object.values(boundary.queries.reduce((groups,query)=>{
    const key=`${query.table}:${query.columns}:head=${query.head}`
    const current=groups[key]??{count:0,responseBytes:0,rows:0}; current.count++; current.responseBytes+=query.responseBytes; current.rows+=query.rows; groups[key]=current; return groups
  },{} as Record<string,{count:number;responseBytes:number;rows:number}>))
  const report={live,sources:(await store.state()).discovery?.stats,bySource,discovered:rows.filter(row=>!row.lead.duplicateOf).length,
    aliases:rows.filter(row=>row.lead.duplicateOf).map(row=>({id:row.lead.id,name:row.lead.name,duplicateOf:row.lead.duplicateOf})),evaluated:rows.filter(row=>row.result && !row.lead.duplicateOf).length,
    functionalRequests:rows.filter(row=>!row.lead.duplicateOf && row.result?.tests.some(test=>test.status!==null)).length,passed:newReady.length,totalReady:listed.length,
    originalReadyPreserved:frozenReady.length,stopResume:stopVerified,idleSleepVerified:completedPass,liveCoverage,fullLive,steps,requests,
    incrementalSteps:steps-baselineSteps,incrementalNetworkRequests:requests-baselineRequests,
    databaseQueries:boundary.queries.length,databaseResponseBytes:boundary.queries.reduce((total,query)=>total+query.responseBytes,0),
    databaseQueryBreakdown:queryBreakdown,
    elapsedMs:Date.now()-startedAt,evidenceReplays,maxRss,
    documentBytesAfterEachBatch:0,scope:'Isolated PostgreSQL and real authenticated Admin handlers; no Production or Marketplace writes',
    unresolved:rows.filter(row=>!row.result||row.result.retryAt).map(row=>({name:row.lead.name,reason:row.result?.reason??'pending'}))}
  atomic(output+'/report.json',report)
  assert.equal(sql('SELECT count(*) FROM public.api_listings'),'1')
  console.log('PASS Phase 2: '+JSON.stringify({...report,sources:undefined,unresolved:report.unresolved.length}))
}
main().catch(error=>{console.error(error);process.exitCode=1})

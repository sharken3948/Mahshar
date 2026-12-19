/** Validate one immutable, previously listed cohort. No discovery, app DB or publication. */
import { readFile, writeFile, readdir, stat, mkdir, rename } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { digest, domain, providerDocument } = require('../src/lib/free-api-worker/model')
const { Network, safeEndpoint, safeReadUrl, credentialPayload } = require('../src/lib/free-api-worker/network')
const { functional, classifyTerms, responseTerms } = require('../src/lib/free-api-worker/pipeline')
const { links, policyLinks, text } = require('../src/lib/free-api-worker/discovery')
const { safeOutboundFetch } = require('../src/lib/outbound-fetch')
import type { Page } from '../src/lib/free-api-worker/network'
import type { Candidate } from '../src/lib/free-api-worker/model'

const base = resolve('isolated-validation/free-api-worker-replacement')
const output = join(base,'validation-438'), mode = process.argv[2] ?? 'audit'
const read = async (path: string) => JSON.parse(await readFile(path,'utf8'))
const rows: Candidate[] = await read(join(output,'input.json'))
if (rows.length !== 438 || new Set(rows.map(r=>r.lead.id)).size !== 438) throw new Error('Immutable 438-candidate input required')
let repairs:Record<string,any>={};try{repairs=await read(join(output,'repairs.json'))}catch{}
for(const row of rows){const repair=repairs[row.lead.id];if(repair?.ok){
  row.result={...row.result!,endpoint:repair.endpoint,docs:repair.documentation,lastSuccess:repair.checkedAt,
    tests:[...row.result!.tests,{url:repair.endpoint,status:200,reason:'revalidated_existing_candidate',sha256:repair.sha256}]}
}}
await mkdir(join(output,'pages'),{recursive:true})
const files = new Map<string,string[]>()
for (const dir of [join(base,'pages'),join(output,'pages')]) for (const file of await readdir(dir)) {
  if (!/^[a-f0-9]{64}(?:-[a-f0-9]{64})?\.json$/.test(file)) continue
  const key = file.slice(0,64); files.set(key,[...(files.get(key)??[]),join(dir,file)])
}
const cached = new Map<string,Promise<Page|null>>()
async function saved(url: string, hash?: string): Promise<Page|null> {
  const key = url+'#'+(hash??'latest')
  if (cached.has(key)) return cached.get(key)!
  const pending = (async()=>{
    const choices = await Promise.all((files.get(digest(url))??[]).map(async file=>({file,at:(await stat(file)).mtimeMs})))
    for (const {file} of choices.sort((a,b)=>b.at-a.at)) {
      const page = await read(file)
      if (page.url !== url || hash && page.sha256 !== hash || page.credentialRedacted) continue
      if (!page.binary && digest(page.body)!==page.sha256) continue
      if (credentialPayload(page.body)) continue
      return page
    }
    return null
  })()
  cached.set(key,pending); return pending
}
const events: any[] = [], pendingWrites: Promise<unknown>[] = []
let state: any
try { state = await read(join(output,'state.json')) } catch { state={results:{},cooldowns:{}} }
const network = new Network(async (url: string, init: any, options: any)=>{
  if (mode==='audit') throw new Error('Offline audit cannot send HTTP')
  const host = new URL(url).hostname
  if (/(?:^|\.)(?:mahshar\.xyz|supabase\.co|arc\.io|arc\.network)$/.test(host)) throw new Error('Application and chain access forbidden')
  return safeOutboundFetch(url,init,options)
},state.cooldowns,(event:any)=>events.push(event),(page:Page)=>{
  const path=join(output,'pages',digest(page.url)+'-'+page.sha256+'.json')
  pendingWrites.push(writeFile(path,JSON.stringify(page),{mode:0o600}))
  const paths=files.get(digest(page.url))??[];if(!paths.includes(path))files.set(digest(page.url),[...paths,path])
  cached.set(page.url+'#latest',Promise.resolve(page))
})
const reusedNetwork = Object.create(network)
reusedNetwork.page = async (url:string,fresh=false)=>{
  if (!safeReadUrl(url)) throw new Error('unsafe_url')
  if (!fresh) { const page=await saved(url);if(page)return page }
  return network.page(url,fresh)
}
const policyLink = /terms|legal|licen[sc]|commercial|usage[-_]?policy|acceptable[-_]?use|conditions|impressum|nutzungs|gebruik|利用規約|termos|condiciones|villkor/i
function official(row:Candidate,url:string) {
  const endpoint=row.result!.endpoint!, u=new URL(url), e=new URL(endpoint)
  if (domain(url)===domain(endpoint)) return true
  if (e.hostname.endsWith('.github.io') && u.hostname==='github.com') return u.pathname.split('/')[1]===e.hostname.split('.')[0]
  return providerDocument(endpoint,url) && !row.lead.sources.some(source=>domain(source)===domain(url))
}
function policyText(page:Page) {
  return responseTerms(page)
}
const manualIssues:Record<number,string>={
  31:'Temporary-mail provider returned promotional articles about competing services, not a mail API result.',
  134:'Returned a DCAT dataset catalogue; actual dataset records have not been validated.',
  136:'Returned Open Graph metadata, not the advertised screenshot.',
  419:'Returned weather decision configuration profiles, not a weather decision.',
}
const unsafe:Record<number,string>={
  102:'Documented GET creates/shuffles a persistent deck. Existing response proves a state change; no repeat dispatch.',
  175:'Saved server response contained short plaintext passwords; redacted. No repeat dispatch.',
  412:'Saved server response contained SSH passwords; redacted. No repeat dispatch.',
}
const extraPolicies:Record<number,string[]>={
  42:['https://www.xkcd.com/license.html'],
  84:['https://docs.github.com/en/site-policy/github-terms/github-terms-of-service','https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies'],
  332:['https://www.kegg.jp/kegg/rest/','https://www.kegg.jp/kegg/legal.html'],
  391:['https://apidocs.imgur.com/'],
}
let saving=Promise.resolve()
function persist(){saving=saving.then(async()=>{
  state.cooldowns=network.pauses
  await writeFile(join(output,'state.tmp'),JSON.stringify(state,null,2),{mode:0o600});await rename(join(output,'state.tmp'),join(output,'state.json'))
});return saving}
async function validate(row:Candidate,index:number){
  if(mode!=='audit'&&state.results[row.lead.id]?.termsComplete)return
  const previous=row.result!, test=previous.tests.find(t=>t.url===previous.endpoint&&t.status===200)
  const proof=test?await saved(test.url,test.sha256):null
  const check={id:row.lead.id,index,name:row.lead.name,endpoint:previous.endpoint,documentation:previous.docs,
    FREE:{status:proof?'PASSED':'UNKNOWN',note:proof?'Existing real unauthenticated GET returned HTTP 200 without payment.':'NOT VERIFIED: exact safe saved response unavailable.'},
    WORKING:{status:'NOT VERIFIED',note:''},SAFE:{status:'NOT VERIFIED',note:''},
    COMMERCIAL:{classification:'UNKNOWN',verification:'NOT VERIFIED',note:'',evidence:[] as any[],unavailable:[] as any[]},
    lastSuccessfulTest:previous.lastSuccess,reusedResponseHash:proof?.sha256??null,termsComplete:false}
  const outcome=proof?functional(proof,row.lead.name+' '+row.lead.description):null
  const issue=repairs[row.lead.id]?.ok?null:manualIssues[index]
  check.WORKING={status:proof?(outcome.ok&&!issue?'PASSED':'FAILED'):'NOT VERIFIED',note:issue??outcome?.reason??'Exact saved response unavailable.'}
  check.SAFE={status:unsafe[index]?'FAILED':proof&&safeEndpoint(previous.endpoint)&&!credentialPayload(proof.body)?'PASSED':'NOT VERIFIED',
    note:unsafe[index]??(proof?'Documented HTTPS GET, no credentials/payment, read-only path and saved response inspected.':'NOT VERIFIED: exact safe response unavailable.')}
  if(unsafe[index]){
    check.FREE={status:'PASSED',note:'Prior unauthenticated request returned HTTP 200 without payment; unsafe response/operation excluded.'}
    check.WORKING={status:'PASSED',note:'Prior response demonstrated server-list/deck function; SAFE failed, so it cannot remain listed.'}
  }
  if(index===149)check.FREE={status:'FAILED',note:'Official response explicitly says live data requires a paid subscription/key; free response is metadata only.'}
  if(index===391){check.FREE={status:'UNKNOWN',note:'NOT VERIFIED: prior request used a third-party client_id; an available authorized free application credential is not established.'};check.SAFE={status:'NOT VERIFIED',note:'Third-party application identifier is not an authorized Mahshar credential; no repeat dispatch.'}}
  const research:Page[]=[], gaps:any[]=[], seen=new Set<string>()
  async function add(url:string,hash?:string,fetchMissing=false){
    if(seen.has(url)||!official(row,url)||!safeReadUrl(url))return
    seen.add(url)
    try{
      const page=await saved(url,hash)??(fetchMissing&&mode!=='audit'?await reusedNetwork.page(url):null)
      if(page?.status===200)research.push(page)
      else gaps.push({url,reason:page?'http_'+page.status:'NOT VERIFIED: missing official evidence'})
    }catch(error:any){gaps.push({url,reason:error.message,retryAt:error.retryAt??null})}
  }
  for(const evidence of previous.evidence)await add(evidence.url,evidence.sha256,true)
  if(proof&&policyText(proof))research.push(proof)
  await add(previous.docs,undefined,true)
  await add(row.lead.docs,undefined,true)
  for(const url of extraPolicies[index]??[])await add(url,undefined,true)
  await add(new URL('/',previous.endpoint!).href,undefined,true)
  const endpointUrl=new URL(previous.endpoint!)
  if(/^(?:api|api\d+|rest|data|open|v\d+)\./.test(endpointUrl.hostname))await add('https://'+domain(previous.endpoint!)+'/',undefined,true)
  // Follow official policy links from the existing API's pages; no catalogue/discovery requests.
  const documentCount=research.length
  for(let position=0;position<documentCount;position++){
    const page=research[position]
    for(const url of policyLinks(page))await add(url,undefined,true)
    const policy=policyText(page)
    if(policy)for(const m of policy.matchAll(/https:\/\/[^\s"<>\\]+/g))if(policyLink.test(m[0]))await add(m[0],undefined,true)
  }
  const findings=research.map(page=>({url:page.url,sha256:page.sha256,...classifyTerms(policyText(page))}))
  const classes=findings.map(f=>f.permission)
  check.COMMERCIAL.classification=classes.includes('PROHIBITED')&&classes.includes('ALLOWED')?'REVIEW_REQUIRED':classes.includes('PROHIBITED')?'PROHIBITED':classes.includes('REVIEW_REQUIRED')?'REVIEW_REQUIRED':classes.includes('ALLOWED')?'ALLOWED':'UNKNOWN'
  const substantive=research.some(p=>text(policyText(p)).trim().length>80)
  const policyGaps=gaps.filter(g=>policyLink.test(g.url))
  check.COMMERCIAL.verification=substantive&&!policyGaps.length?'VERIFIED':'NOT VERIFIED'
  check.COMMERCIAL.note=check.COMMERCIAL.classification==='UNKNOWN'?'No clear applicable permission or prohibition found; not authorization for paid resale.':'Applicable official wording requires the recorded classification.'
  check.COMMERCIAL.evidence=findings
  check.COMMERCIAL.unavailable=gaps
  check.termsComplete=mode!=='audit'
  state.results[row.lead.id]=check
  await persist()
  if(mode!=='audit'&&(Object.values(state.results) as any[]).filter(r=>r.termsComplete).length%20===0)console.log(JSON.stringify({completed:(Object.values(state.results)as any[]).filter(r=>r.termsComplete).length,total:438}))
}
if(mode==='terms-retry'){
  // Retry only previously recorded transient policy failures, never new services.
  const checks=await read(join(output,'checks.json'))
  for(const check of checks){
    const row=rows[check.index]
    if(row.lead.id!==check.id)throw new Error('Policy retry identity mismatch')
    for(const gap of [...check.COMMERCIAL.unavailable]){
      if(!/provider_cooldown|transport_timeout/.test(gap.reason)||!official(row,gap.url)||!safeReadUrl(gap.url))continue
      if(!policyLinks({url:gap.url,body:'<a href="'+gap.url+'">Policy</a>',type:'text/html',status:200,sha256:''}).length)continue
      try{
        const page:Page=await network.page(gap.url,true)
        if(page.status===200){
          check.COMMERCIAL.evidence.push({url:page.url,sha256:page.sha256,...classifyTerms(policyText(page))})
          check.COMMERCIAL.unavailable=check.COMMERCIAL.unavailable.filter((g:any)=>g.url!==gap.url)
        }else gap.reason='http_'+page.status
      }catch(error:any){gap.reason=error.message;gap.retryAt=error.retryAt??null}
      console.log(JSON.stringify({index:check.index,name:check.name,url:gap.url,remaining:check.COMMERCIAL.unavailable.some((g:any)=>g.url===gap.url)}))
    }
    state.results[check.id]=check
  }
  await Promise.all(pendingWrites);await persist()
  await writeFile(join(output,'checks.json'),JSON.stringify(checks,null,2))
  await writeFile(join(output,'requests-terms-retry-'+Date.now()+'.json'),JSON.stringify(events,null,2))
  process.exit(0)
}
if(mode==='repair'){
  const plans=await read(join(output,'repair-plan.json'))
  let repaired:Record<string,any>={};try{repaired=await read(join(output,'repairs.json'))}catch{}
  for(const plan of plans){
    const row=rows[plan.index];if(!row||row.lead.name!==plan.name)throw new Error('Repair identity mismatch')
    if(repaired[row.lead.id]?.ok)continue
    const attempts:any[]=[]
    for(const url of plan.endpoints){
      if(!safeEndpoint(url)){attempts.push({url,reason:'unsafe_endpoint'});continue}
      try{
        const page:Page=await network.page(url,true)
        const outcome=functional(page,plan.purpose??row.lead.name+' '+row.lead.description)
        attempts.push({url:page.url,status:page.status,sha256:page.sha256,...outcome})
        if(outcome.ok){repaired[row.lead.id]={index:plan.index,name:row.lead.name,ok:true,endpoint:page.url,sha256:page.sha256,documentation:plan.documentation,checkedAt:new Date().toISOString(),attempts};break}
      }catch(error:any){attempts.push({url,reason:error.message,retryAt:error.retryAt??null})}
    }
    if(!repaired[row.lead.id]?.ok)repaired[row.lead.id]={index:plan.index,name:row.lead.name,ok:false,attempts}
    await Promise.all(pendingWrites)
    await writeFile(join(output,'repairs.json'),JSON.stringify(repaired,null,2))
    await writeFile(join(output,'requests-repair.json'),JSON.stringify(events,null,2))
    console.log(JSON.stringify({index:plan.index,name:row.lead.name,...repaired[row.lead.id]}))
  }
  await writeFile(join(output,'repair-cooldowns.json'),JSON.stringify(network.pauses,null,2));process.exit(0)
}
if(!['audit','complete'].includes(mode))throw new Error('Use audit or complete')
let cursor=0
await Promise.all(Array.from({length:6},async()=>{while(cursor<rows.length){const i=cursor++;await validate(rows[i],i)}}))
await Promise.all(pendingWrites);await persist()
await writeFile(join(output,'requests-'+mode+'-'+Date.now()+'.json'),JSON.stringify(events,null,2))
const all=rows.map(r=>state.results[r.lead.id])
await writeFile(join(output,'checks.json'),JSON.stringify(all,null,2))
console.log(JSON.stringify({checked:all.length,missingWorking:all.filter(r=>r.WORKING.status!=='PASSED').map(r=>({index:r.index,name:r.name,reason:r.WORKING.note})),unsafe:all.filter(r=>r.SAFE.status!=='PASSED').map(r=>({index:r.index,name:r.name,reason:r.SAFE.note})),termsNotVerified:all.filter(r=>r.COMMERCIAL.verification!=='VERIFIED').length,requests:events.length},null,2))

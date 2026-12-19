/** Finite official-document review of the immutable 415-candidate cohort. No API tests. */
import {readFile,writeFile,mkdir} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
const {Network,safeReadUrl}=require('../src/lib/free-api-worker/network')
const {digest,domain,providerDocument}=require('../src/lib/free-api-worker/model')
const {links,text}=require('../src/lib/free-api-worker/discovery')
const {safeOutboundFetch}=require('../src/lib/outbound-fetch')
const root=resolve('isolated-validation/free-api-worker-replacement/commercial-review-415')
const read=async(p:string)=>JSON.parse(await readFile(p,'utf8'))
const input=await read(join(root,'input.json')), prior=await read(join(root,'prior-checks.json')), index=await read(join(root,'page-index.json'))
if(input.length!==415||new Set(input.map((r:any)=>r.lead.id)).size!==415)throw new Error('Exactly 415 frozen IDs required')
const mode=process.argv[2]??'offline'
if(!['offline','complete'].includes(mode))throw new Error('Use offline or complete')
await mkdir(join(root,'pages'),{recursive:true})
const knownFunctions=new Set(input.flatMap((r:any)=>[r.result.endpoint,...r.result.tests.map((t:any)=>t.url)]).filter(Boolean).map((u:string)=>{const x=new URL(u);return x.origin+x.pathname.replace(/\/$/,'')}))
const documentPath=/(?:^|\/)(?:docs?|documentation|developers?|reference|api-guide|help|about|terms[^/]*|privacy[^/]*|legal|licen[sc][^/]*|polic(?:y|ies)|conditions|impressum|tos|nutzungsbedingungen)(?:\/|$|[._-])/i
const legalPath=/(?:^|[/_-])(?:terms|privacy|legal|licen[sc]e|licensing|commercial|usage-policy|acceptable-use|conditions|impressum|tos|nutzungsbedingungen|datenschutz|termos|privacidade|condiciones|villkor)(?:[/_.-]|$)/i
function policy(url:string){try{const u=new URL(url);return legalPath.test(u.pathname)&&!/(?:assets|fonts|_next|_astro)\/|\.(?:js|css|woff2?|ttf|png|svg)$|license-plates|glossary-of-commonly-used-terms/i.test(u.pathname)}catch{return false}}
function isDoc(p:any){return p?.status===200&&!p.binary&&/(?:html|markdown|text\/plain)/i.test(p.type)&&text(p.body).trim().length>80&&!/^\s*[\[{]/.test(p.body)}
function repo(url:string){try{const u=new URL(url);return /^(?:github.com|raw.githubusercontent.com)$/.test(u.hostname)?u.pathname.split('/').slice(1,3).join('/').toLowerCase():null}catch{return null}}
function official(row:any,url:string){
 const u=new URL(url),endpoint=row.result.endpoint
 if(/(?:^|\.)(?:freepublicapis.com|publicapis.dev|publicapis.io|apis.guru)$/.test(u.hostname))return false
 if(repo(url))return !!repo(row.lead.docs)&&repo(url)===repo(row.lead.docs)
 return providerDocument(endpoint,url)||domain(row.lead.docs)===domain(url)&&!repo(row.lead.docs)
}
const memo=new Map<string,Promise<any>>()
async function cached(url:string){if(memo.has(url))return memo.get(url);const task=(async()=>{
 for(const file of [...index[url]??[]].reverse()){const p=await read(file);if(digest(p.body)===p.sha256&&!p.credentialRedacted)return p}return null
})();memo.set(url,task);return task}
let state:any={results:{},cooldowns:{}};try{state=await read(join(root,'state.json'))}catch{}
const events:any[]=[],writes:Promise<any>[]=[]
const network=new Network(async(url:string,init:any,options:any)=>{
 const u=new URL(url),key=u.origin+u.pathname.replace(/\/$/,'')
 if(knownFunctions.has(key))throw new Error('Functional endpoint forbidden during terms review')
 if(/(?:^|\.)(?:mahshar.xyz|supabase.co|arc.io|arc.network)$/.test(u.hostname))throw new Error('Application access forbidden')
 if(!['/robots.txt','/'].includes(u.pathname)&&!documentPath.test(u.pathname)&&!policy(url))throw new Error('Non-document request forbidden')
 if(u.pathname==='/'&&/^(?:api\d*|rest|data|statsapi)\./.test(u.hostname))throw new Error('API root forbidden')
 if(/^(?:github.com|raw.githubusercontent.com)$/.test(u.hostname))throw new Error('No uncached repository crawl')
 return safeOutboundFetch(url,init,options)
},state.cooldowns,(e:any)=>events.push(e),(p:any)=>{
 const file=join(root,'pages',digest(p.url)+'-'+p.sha256+'.json');writes.push(writeFile(file,JSON.stringify(p),{mode:0o600}));memo.set(p.url,Promise.resolve(p))
})
let saving=Promise.resolve()
const persist=()=>saving=saving.then(async()=>{state.cooldowns=network.pauses;await writeFile(join(root,'state.json'),JSON.stringify(state,null,2));await writeFile(join(root,'requests.json'),JSON.stringify(events,null,2))})
async function review(row:any,position:number){
 if(mode==='complete'&&state.results[row.lead.id]?.complete)return
 const before=prior.find((c:any)=>c.id===row.lead.id), documents:any[]=[],unavailable:any[]=[],seen=new Set<string>()
 async function add(url:string,kind:string,fetch=true){
  if(!url||seen.has(url)||!official(row,url)||!safeReadUrl(url))return
  seen.add(url)
  try{
   let p=await cached(url)
   if(!p&&fetch&&mode==='complete')p=await network.page(url)
   if(isDoc(p))documents.push({url:p.url,sha256:p.sha256,type:policy(p.url)?'terms/privacy':kind,body:text(p.body)})
   else unavailable.push({url,reason:p?'NOT FOUND: not a readable official document (HTTP '+p.status+')':'NOT FOUND: no saved official document'})
  }catch(e:any){unavailable.push({url,reason:'NOT FOUND: '+e.message})}
 }
 // Existing docs and official policy evidence only; functional response bodies are not re-read as new documents.
 for(const url of [row.lead.docs,row.result.docs])await add(url,'documentation')
 for(const e of before.COMMERCIAL.evidence)if(policy(e.url))await add(e.url,'terms/privacy')
 const homepage=new URL('/',row.result.endpoint).href
 if(!documents.some(p=>p.type==='terms/privacy')){
  await add(homepage,'website')
  const u=new URL(row.result.endpoint)
  if(/^(?:api\d*|rest|data|statsapi|open|v\d+)\./.test(u.hostname))await add('https://'+domain(row.result.endpoint)+'/','website')
 }
 // One link level from the selected documents. No recursion, unrelated links or operation investigation.
 const seeds=[...documents]
 for(const doc of seeds){
  const page=await cached(doc.url);if(!page)continue
  const selected=links(page).filter((u:string)=>official(row,u)&&policy(u))
  const primary=new Map<string,string>()
  for(const url of selected){const u=new URL(url);const key=u.pathname.replace(/^\/[a-z]{2}(?:-[A-Za-z]+)?\//,'/');if(!primary.has(key)||/\/en\//.test(u.pathname))primary.set(key,url)}
  for(const url of primary.values())await add(url,'terms/privacy')
 }
 // Preserve the prior explicitly scoped permission decision for later manual adjudication.
 const result={id:row.lead.id,position,originalIndex:before.index,name:row.lead.name,endpoint:row.result.endpoint,
  documentation:documents.some(p=>p.type==='documentation')?'FOUND':'NOT FOUND',termsPrivacy:documents.some(p=>p.type==='terms/privacy')?'FOUND':'NOT FOUND',
  documents,unavailable,previousClassification:row.result.permission,priorManual:before.COMMERCIAL.manualReview??null,
  classification:'UNKNOWN',complete:mode==='complete',checkedAt:new Date().toISOString()}
 state.results[row.lead.id]=result;await persist()
 if(mode==='complete'&&Object.values(state.results).filter((r:any)=>r.complete).length%25===0)console.log(JSON.stringify({completed:Object.values(state.results).filter((r:any)=>r.complete).length,total:415}))
}
let cursor=0
await Promise.all(Array.from({length:5},async()=>{while(cursor<input.length){const n=cursor++;await review(input[n],n)}}))
await Promise.all(writes);await persist()
const results=input.map((r:any)=>state.results[r.lead.id]);await writeFile(join(root,'research.json'),JSON.stringify(results,null,2))
// Context-preserving review excerpts, not automatic permission decisions.
const excerpts=results.map((r:any)=>({...r,documents:r.documents.map((p:any)=>({...p,body:undefined,
 passages:[...p.body.matchAll(/[^.!?\n]{0,180}(?:resell|resale|redistribut\w*|commercial|non.commercial|sublicen\w*|sell\s+(?:access|data)|CC[- ]BY|CC0|Creative Commons)[^.!?\n]{0,450}[.!?]?/gi)].map(m=>m[0].trim())})).filter((p:any)=>p.passages.length)}))
await writeFile(join(root,'review-excerpts.json'),JSON.stringify(excerpts,null,2))
console.log(JSON.stringify({reviewed:results.length,complete:results.filter((r:any)=>r.complete).length,docsFound:results.filter((r:any)=>r.documentation==='FOUND').length,termsPrivacyFound:results.filter((r:any)=>r.termsPrivacy==='FOUND').length,requests:events.length}))

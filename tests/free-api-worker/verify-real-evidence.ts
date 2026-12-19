/** Offline consistency check of real saved results; no network or database access. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { digest, usableCandidates, type Candidate } from '../../src/lib/free-api-worker/model'
import { functional } from '../../src/lib/free-api-worker/pipeline'

const base='isolated-validation/free-api-worker-replacement/discovery-phase2/'
const read=(path:string)=>JSON.parse(readFileSync(path,'utf8'))
const original=read('isolated-validation/free-api-worker-replacement/inventory-completion/listed-candidates.json') as Candidate[]
const listed=read(base+'listed-candidates.json') as Candidate[]
const evaluation=read(base+'evaluation.json').rows as Candidate[]
const report=read(base+'report.json')
const originalIds=new Set(original.map(row=>row.lead.id))
assert.equal(original.length,656)
for(const row of original) {
  const saved=listed.find(candidate=>candidate.lead.id===row.lead.id)
  assert.deepEqual(saved?.lead,row.lead)
  assert.deepEqual(saved?.result,row.result)
}
const added=listed.filter(row=>!originalIds.has(row.lead.id))
for(const row of added) {
  const result=row.result!
  const test=result.tests.find(test=>test.url===result.endpoint && test.status===200 && test.sha256)
  assert.ok(test,row.lead.name+' has a saved successful response')
  const page=read(base+'pages/'+digest(test.url)+'-'+test.sha256+'.json')
  assert.equal(page.sha256,test.sha256)
  assert.equal(functional(page,row.lead.name+' '+row.lead.description).ok,true,row.lead.name)
}
assert.deepEqual(usableCandidates(evaluation).map(row=>row.lead.id).sort(),listed.map(row=>row.lead.id).sort())
assert.equal(added.length,report.passed)
assert.equal(listed.length,report.totalReady)
console.log(JSON.stringify({originalPreserved:656,newRealResponsesVerified:added.length,totalReady:listed.length,networkRequests:0}))

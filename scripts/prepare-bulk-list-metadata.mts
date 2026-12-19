// Local preparation only: reads exact public endpoints, uses Seller's scoreApi,
// and writes a reviewable update plan. This script has no database write client.
import assert from 'node:assert/strict'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'dotenv'

const targetIds = new Set([
  '84db61c2-8170-4cfa-8c3a-2910563e62bf', '2231b4ee-9d36-4899-bf6f-b269057ca4c3',
  '436a9311-7513-4d57-acdf-6536c248d521', 'a718b0fb-8f47-4de6-b357-760e4164ca79',
  '0d434e5e-7e49-4006-a60d-7c5391ffddfe',
])
const [inputPath, outputPath, previousPath] = process.argv.slice(2)
assert(inputPath && outputPath && process.argv.length >= 4 && process.argv.length <= 5, 'Supply snapshot JSON, output directory and optional prior results')
const rows = JSON.parse(await readFile(resolve(inputPath), 'utf8')) as Record<string, any>[]
assert.equal(rows.length, 5)
assert.deepEqual(new Set(rows.map(row => row.id)), targetIds)
for (const row of rows) {
  assert.equal(row.seller_wallet, '0x540a0027509b1c9aa0a2c5c65491cc97083e16de')
  assert.equal(row.auth_type, 'public'); assert.equal(row.method, 'GET')
  assert.equal(row.category, 'Other'); assert.equal(row.score, null)
  assert.match(row.free_worker_candidate_id, /^[a-f0-9]{64}$/)
}
const env = parse(await readFile('.env.local'))
for (const key of ['GROQ_API_KEY', 'GROQ_MODEL']) if (!process.env[key] && env[key]) process.env[key] = env[key]
const { scoreApi, groq, GROQ_MODEL } = await import('../src/lib/groq')
const { safeOutboundFetch } = await import('../src/lib/outbound-fetch')
const { readResponseBytes, MAX_SAFE_SERIALIZED_RESPONSE_BYTES } = await import('../src/lib/proxy-response')
const output = resolve(outputPath)
await mkdir(output, { recursive: true, mode: 0o700 })
const results: Record<string, any>[] = []
const previous: Record<string, any>[] = previousPath ? JSON.parse(await readFile(resolve(previousPath), 'utf8')) : []
// Shape-only diagnostics: no raw model content, HTTP headers or credentials are logged.
let diagnostics: Record<string, unknown>[] = []
const create = groq.chat.completions.create.bind(groq.chat.completions)
groq.chat.completions.create = (async (...args: Parameters<typeof create>) => {
  const response = await create(...args) as import('groq-sdk/resources/chat/completions').ChatCompletion
  const choice = response.choices?.[0]
  let value: Record<string, any> = {}
  try { value = JSON.parse(choice?.message.content ?? '{}') } catch { /* capture only parse state */ }
  diagnostics.push({ finishReason: choice?.finish_reason, contentLength: choice?.message.content?.length ?? 0,
    keys: Object.keys(value), scoreType: typeof value.score, approvedType: typeof value.approved,
    summaryLength: typeof value.summary === 'string' ? value.summary.length : null,
    arrayTypes: ['critical_issues', 'warnings', 'positives'].map(key => ({ key, isArray: Array.isArray(value[key]),
      valid: Array.isArray(value[key]) && value[key].every((item: unknown) => typeof item === 'string' && item.length <= 1000) })) })
  return response
}) as typeof groq.chat.completions.create
for (const row of rows) {
  const completed = previous.find(item => item.id === row.id && item.ready)
  if (completed) {
    assert.deepEqual(completed.before, row, 'Cannot reuse analysis for a changed snapshot')
    results.push(completed)
    console.log(JSON.stringify({ name: row.name, ready: true, reused: true, category: completed.category, score: completed.score }))
    continue
  }
  let stage = 'endpoint'
  diagnostics = []
  try {
    const started = Date.now()
    const response = await safeOutboundFetch(row.endpoint_url, { method: 'GET', redirect: 'manual' }, { timeoutMs: 15_000 })
    assert(response.ok, `endpoint_http_${response.status}`)
    const text = new TextDecoder().decode(await readResponseBytes(response.body, MAX_SAFE_SERIALIZED_RESPONSE_BYTES))
    let body: unknown
    try { body = JSON.parse(text) } catch { body = text }
    stage = 'groq'
    const review = await scoreApi({
      name: row.name, description: row.description, category: '', endpoint_url: row.endpoint_url,
      method: row.method, auth_type: row.auth_type, example_request: row.example_request,
      example_response: row.example_response ?? undefined,
      endpoint_query_parameter_names: [...new URL(row.endpoint_url).searchParams.keys()],
    }, { success: true, status: response.status, latency_ms: Date.now() - started, body })
    assert(review.approved && review.critical_issues.length === 0, 'review_requires_attention')
    assert(review.suggestions.category, 'category_inconclusive')
    assert(Number.isInteger(review.score) && review.score >= 1 && review.score <= 10, 'score_inconclusive')
    results.push({ id: row.id, name: row.name, ready: true, before: row,
      category: review.suggestions.category, score: review.score, model: GROQ_MODEL,
      endpointStatus: response.status, summary: review.summary, warnings: review.warnings,
      preparedAt: new Date().toISOString() })
    console.log(JSON.stringify({ name: row.name, ready: true, category: review.suggestions.category, score: review.score }))
  } catch (error) {
    // Raw provider/SDK errors can carry URLs or credentials. Keep only bounded classifications.
    const reason = error instanceof assert.AssertionError ? String(error.message).slice(0,100)
      : error instanceof Error && error.name === 'ReviewInconclusiveError' ? 'groq_inconclusive' : 'analysis_unavailable'
    results.push({ id: row.id, name: row.name, ready: false, reason, stage, diagnostics })
    console.log(JSON.stringify({ name: row.name, ready: false, reason, stage, diagnostics }))
  }
}
await writeFile(resolve(output, 'results.json'), JSON.stringify(results, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
if (results.some(row => !row.ready)) process.exitCode = 1
else {
  const literal = (value: unknown) => value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'"
  const guards = ['id', 'name', 'description', 'seller_wallet', 'price_per_call', 'endpoint_url', 'method',
    'auth_type', 'free_worker_candidate_id', 'verified_at', 'is_active', 'category', 'score']
  const statements = results.map(result => `  UPDATE public.api_listings SET category = ${literal(result.category)}, score = ${result.score}\n    WHERE ${guards.map(key => `${key} IS NOT DISTINCT FROM ${literal(result.before[key])}`).join('\n      AND ')};\n  GET DIAGNOSTICS changed = ROW_COUNT;\n  IF changed <> 1 THEN RAISE EXCEPTION 'Listing changed; regenerate correction for ${result.id}'; END IF;`)
  const sql = '-- PREPARED ONLY. Requires separate approval before Production execution.\n-- Only category and score change; all five updates commit together or none do.\nBEGIN;\nDO $correction$\nDECLARE changed integer;\nBEGIN\n' + statements.join('\n') + '\nEND\n$correction$;\nCOMMIT;\n'
  await writeFile(resolve(output, 'corrections.sql'), sql, { flag: 'wx', mode: 0o600 })
}

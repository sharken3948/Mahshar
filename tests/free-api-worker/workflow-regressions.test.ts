import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PostgrestClient } from '@supabase/postgrest-js'
import { SUCCESSFUL_TEST_CONTAINMENT } from '../../src/lib/free-api-worker/store'
import { runWorkerBurst, WORKER_BATCHES_PER_STEP, WORKER_STEP_BURST_MS } from '../../src/lib/free-api-worker/workflow-burst'

async function serializedContainment(value: string | readonly unknown[]) {
  let request = ''
  const client = new PostgrestClient('https://example.invalid', {
    fetch: async input => {
      request = String(input)
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  await client.from('free_worker_apis').select('id').contains('result->tests', value)
  return new URL(request).searchParams.get('result->tests')
}

test('Admin Ready-to-List query sends JSONB containment instead of a PostgreSQL object array', async () => {
  assert.equal(await serializedContainment([{ status: 200 }]), 'cs.{[object Object]}', 'reproduces the Production failure')
  assert.equal(await serializedContainment(SUCCESSFUL_TEST_CONTAINMENT), 'cs.[{"status":200}]')
})

test('one durable worker step amortizes eight fast checkpointed batches', async () => {
  let batches = 0
  assert.equal(await runWorkerBurst(async () => { batches++; return 'continue' }, () => 0), 'continue')
  assert.equal(batches, WORKER_BATCHES_PER_STEP)
})

test('worker burst preserves terminal and durable-wait boundaries', async () => {
  let batches = 0
  assert.equal(await runWorkerBurst(async () => ++batches === 3 ? 'done' : 'continue', () => 0), 'done')
  assert.equal(batches, 3)
  batches = 0
  const wait = { waitUntil: '2026-11-16T08:00:00.000Z' }
  assert.deepEqual(await runWorkerBurst(async () => ++batches === 2 ? wait : 'continue', () => 0), wait)
  assert.equal(batches, 2)
})

test('worker burst stops adding batches after its time window', async () => {
  let batches = 0
  const times = [0, WORKER_STEP_BURST_MS]
  assert.equal(await runWorkerBurst(async () => { batches++; return 'continue' }, () => times.shift() ?? WORKER_STEP_BURST_MS), 'continue')
  assert.equal(batches, 1)
})

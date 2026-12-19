export type WorkerStepResult = 'continue' | 'done' | { waitUntil: string }

/**
 * Amortize fast, fully checkpointed batches across one durable Workflow step.
 * A slow batch can add at most one further batch after the time window, while
 * the hard batch cap bounds stop latency and the scope of a platform retry.
 */
export const WORKER_BATCHES_PER_STEP = 8
export const WORKER_STEP_BURST_MS = 60_000

export async function runWorkerBurst(
  runBatch: () => Promise<WorkerStepResult>,
  now: () => number = Date.now,
): Promise<WorkerStepResult> {
  const started = now()
  for (let batch = 0; batch < WORKER_BATCHES_PER_STEP; batch++) {
    const result = await runBatch()
    if (result !== 'continue') return result
    if (batch + 1 === WORKER_BATCHES_PER_STEP || now() - started >= WORKER_STEP_BURST_MS) return 'continue'
  }
  return 'continue'
}

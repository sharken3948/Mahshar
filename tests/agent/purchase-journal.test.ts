import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { mkdtemp, readFile, writeFile, stat, chmod, symlink, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { MahsharPublicAgent, AgentPurchaseError, MemoryCapabilityStore,
  type AgentSigner, type PublicAgentListing, type PurchaseJournal } from '../../scripts/mahshar-agent-client.mjs'
import { JsonPurchaseJournal } from '../../scripts/mahshar-agent-journal.mjs'
import { alice, bob, reset, state } from '../marketplace/fixtures'
import { issuePurchaseAccess } from '../../src/lib/marketplace/purchase-access'
import { GET } from '../../src/app/api/calls/last-response/route'

// Same synthetic acknowledgement, interrupted-stream and restart boundaries as offline Canary.
// Recovery uses the actual retained-response handler; no network or private Canary state is used.
beforeEach(reset)
const wallet = alice.address.toLowerCase(), origin = 'https://mahshar.test'
const apiId = '11111111-1111-4111-8111-111111111111'
const payTo = '0x' + '22'.repeat(20), verifyingContract = '0x' + '33'.repeat(20)
const listing: PublicAgentListing = {
  id: apiId, name: 'Offline journal fixture', price_per_call_usdc: 0.001,
  method: 'GET', proxy_style: 'path', proxy_url: `${origin}/api/proxy/${apiId}`,
  request: { outer_method: 'GET', body: { supported: false, required: false, example: null },
    dynamic_path: { supported: false, transport: null }, query_parameters: [] },
}
type Mode = 'normal' | 'interrupted' | 'missing-capability' | 'bad-ack' | 'http500' | 'wrong-wallet'
function fixture(journal: PurchaseJournal = new MemoryCapabilityStore()) {
  const counts = { signatures: 0, probes: 0, payments: 0, provider: 0, recovery: 0 }
  let mode: Mode = 'normal', recoveryInterrupted = false
  const signer: AgentSigner = { address: alice.address, signTypedData: async () => {
    counts.signatures++; return `0x${'ab'.repeat(65)}`
  } }
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    if (url.pathname === '/api/agent/discover') return Response.json({ openapi_url: '/api/openapi', apis: [listing],
      payment_recipient: payTo, payment_domain: { name: 'GatewayWalletBatched', version: '1', verifyingContract } })
    if (url.pathname === '/api/openapi') return new Response('openapi: 3.1.0\n')
    if (url.pathname === '/api/calls/last-response') {
      counts.recovery++
      assert.equal(headers.has('payment-signature'), false)
      assert.equal(headers.has('cookie'), false)
      if (recoveryInterrupted) return new Response(new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('{"response_body":"partial'))
        c.error(Error('synthetic interrupted recovery'))
      } }))
      return GET(new Request(url, init) as never)
    }
    assert.equal(url.pathname, `/api/proxy/${apiId}`)
    if (!headers.has('payment-signature')) {
      counts.probes++
      const challenge = { x402Version: 2, resource: { url: url.href }, accepts: [{ scheme: 'exact', network: 'eip155:5042',
        asset: '0x3600000000000000000000000000000000000000', amount: '1100', payTo, maxTimeoutSeconds: 345600,
        extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract } }] }
      return Response.json({}, { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify(challenge)).toString('base64') } })
    }
    counts.payments++; counts.provider++
    const number = counts.payments, purchaseId = `purchase-${number}`, attemptId = `attempt-${number}`
    state.tables.purchases.push({ id: purchaseId, api_id: apiId, buyer_wallet: wallet })
    state.tables.api_calls.push({ api_id: apiId, buyer_wallet: wallet, purchase_id: purchaseId, success: mode !== 'http500',
      response_body: { number }, response_expires_at: '2099-01-01T00:00:00Z' })
    const token = issuePurchaseAccess({ purchaseId, apiId, buyerWallet: mode === 'wrong-wallet' ? bob.address : wallet })
    const ack = Buffer.from(JSON.stringify({ success: true, payer: wallet, network: 'eip155:5042', transaction: 'shared-batch' })).toString('base64')
    const responseHeaders: Record<string, string> = mode === 'bad-ack' ? {} : { 'payment-response': ack }
    if (mode === 'interrupted') return new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`{"purchase_access_token":"${token}`))
      c.error(Error(`synthetic lost body ${token} ${headers.get('payment-signature')}`))
    } }), { headers: responseHeaders })
    return Response.json({ response: { number }, attemptId, payment: 'ACCOUNTING_COMPLETE',
      delivery_state: mode === 'http500' ? 'FAILED_FINAL' : 'SUCCEEDED',
      ...(mode !== 'missing-capability' && { purchase_access_token: token }) }, {
      status: mode === 'http500' ? 500 : 200, headers: responseHeaders,
    })
  }
  const agent = new MahsharPublicAgent(origin, signer, journal, fetcher)
  return { agent, counts, signer, fetcher, journal, mode: (value: Mode) => { mode = value },
    interruptRecovery: (value: boolean) => { recoveryInterrupted = value },
    ready: () => agent.discover() }
}
async function temporary(run: (path: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'mahshar-journal-test-'))
  try { await run(join(directory, 'purchases.json')) } finally { await rm(directory, { recursive: true, force: true }) }
}

test('two purchases of one API retain exact capabilities despite a shared batch; recovery has no payment or signature', async () => {
  const f = fixture(); await f.ready()
  const one = await f.agent.execute(listing), two = await f.agent.execute(listing)
  assert.notEqual(one.journalId, two.journalId)
  for (const [identity, number] of [[{ journalId: one.journalId }, 1], [{ attemptId: 'attempt-2' }, 2], [{ purchaseId: 'purchase-1' }, 1]] as const) {
    assert.deepEqual((await f.agent.retrieve(listing, identity)).response_body, { number })
  }
  assert.deepEqual(f.counts, { signatures: 2, probes: 2, payments: 2, provider: 2, recovery: 3 })
  const record = await f.journal.get(origin, wallet, apiId, { journalId: one.journalId })
  assert.equal(record?.purchaseId, 'purchase-1'); assert.equal(record?.attemptId, 'attempt-1')
  assert.equal(record?.payment.amountAtomic, '1100')
  assert.equal(JSON.stringify(record).includes(one.paymentSignature), false)
  await assert.rejects(f.agent.retrieve(listing, undefined as never), /Exact purchase journal lookup failed/)
  assert.equal(f.counts.recovery, 3)
})

test('atomic file journal preserves both purchases across restart and concurrent writers, with private permissions', async () => temporary(async path => {
  const f = fixture(new JsonPurchaseJournal(path)); await f.ready()
  const secondAgent = new MahsharPublicAgent(origin, f.signer, new JsonPurchaseJournal(path), f.fetcher)
  await secondAgent.discover()
  const [one, two] = await Promise.all([f.agent.execute(listing), secondAgent.execute(listing)])
  const restarted = new MahsharPublicAgent(origin, { address: alice.address, signTypedData: async () => { throw Error('must not sign') } },
    new JsonPurchaseJournal(path), f.fetcher)
  const before = { ...f.counts }
  assert.deepEqual((await restarted.retrieve(listing, { journalId: one.journalId })).response_body, one.data.response)
  assert.deepEqual((await restarted.retrieve(listing, { journalId: two.journalId })).response_body, two.data.response)
  assert.equal(f.counts.payments, before.payments); assert.equal(f.counts.signatures, before.signatures)
  const stored = await readFile(path, 'utf8')
  assert.equal(JSON.parse(stored).purchases.length, 2)
  assert.equal(stored.includes(one.paymentSignature), false)
  assert.equal(stored.includes(two.paymentSignature), false)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.equal((await stat(join(path, '..'))).mode & 0o777, 0o700)
}))

test('a separate restarted process retrieves one exact saved purchase without discovery, signing or execution', async () => temporary(async path => {
  const f = fixture(new JsonPurchaseJournal(path)); await f.ready()
  const one = await f.agent.execute(listing)
  const child = `
    import { MahsharPublicAgent } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'scripts/mahshar-agent-client.mts')).href)};
    import { JsonPurchaseJournal } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'scripts/mahshar-agent-journal.mts')).href)};
    globalThis.fetch=async()=>{throw Error('Network forbidden')};
    let calls=0;
    const journal=new JsonPurchaseJournal(process.env.JOURNAL_TEST_PATH);
    const row=await journal.get(${JSON.stringify(origin)},${JSON.stringify(wallet)},${JSON.stringify(apiId)},{purchaseId:'purchase-1'});
    const agent=new MahsharPublicAgent(${JSON.stringify(origin)},{address:${JSON.stringify(wallet)},signTypedData:async()=>{throw Error('Signing forbidden')}},journal,async(url,init)=>{
      if(new URL(url).pathname!='/api/calls/last-response'||new Headers(init.headers).get('x-mahshar-purchase-access')!==row.purchaseAccessToken||new Headers(init.headers).has('payment-signature'))throw Error('Unexpected call');
      calls++;return Response.json({response_body:{number:1}});
    });
    const result=await agent.retrieve(${JSON.stringify(listing)},{journalId:${JSON.stringify(one.journalId)}});
    console.log(JSON.stringify({result,calls}));
  `
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', child], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 120_000, env: { ...process.env, JOURNAL_TEST_PATH: path },
  })
  assert.equal(result.status, 0, 'offline restarted process must succeed')
  assert.deepEqual(JSON.parse(result.stdout), { result: { response_body: { number: 1 } }, calls: 1 })
  assert.equal(result.stdout.includes(one.paymentSignature), false)
}))

test('initial interrupted delivery retains uncertain evidence and acknowledgement but cannot recover a capability never received', async () => temporary(async path => {
  const f = fixture(new JsonPurchaseJournal(path)); await f.ready(); f.mode('interrupted')
  let error: AgentPurchaseError | undefined
  try { await f.agent.execute(listing) } catch (e) { error = e as AgentPurchaseError }
  assert.ok(error instanceof AgentPurchaseError)
  assert.match(error.message, /do not make another payment/i)
  const row = await new JsonPurchaseJournal(path).get(origin, wallet, apiId, { journalId: error.journalId })
  assert.equal(row?.state, 'uncertain'); assert.equal(row?.settlementReference, 'shared-batch')
  assert.equal(row?.purchaseAccessToken, undefined); assert.equal(row?.attemptId, undefined)
  assert.ok(row?.authorizationIdentity); assert.ok(row?.payment.nonce)
  await assert.rejects(f.agent.retrieve(listing, { journalId: error.journalId }), /No capability retained/)
  assert.deepEqual(f.counts, { signatures: 1, probes: 1, payments: 1, provider: 1, recovery: 0 })
}))

test('missing initial capability is never replaced with an earlier purchase of the same API', async () => {
  const f = fixture(); await f.ready(); const one = await f.agent.execute(listing); f.mode('missing-capability')
  let id = ''
  try { await f.agent.execute(listing) } catch (e) { id = (e as AgentPurchaseError).journalId }
  assert.ok(id)
  await assert.rejects(f.agent.retrieve(listing, { journalId: id }), /No capability retained/)
  assert.deepEqual((await f.agent.retrieve(listing, { journalId: one.journalId })).response_body, { number: 1 })
  assert.equal(f.counts.payments, 2); assert.equal(f.counts.recovery, 1)
})

test('interrupted recovery returns no partial body and fresh recovery uses only the saved capability', async () => {
  const f = fixture(); await f.ready(); const one = await f.agent.execute(listing)
  f.interruptRecovery(true)
  await assert.rejects(f.agent.retrieve(listing, { journalId: one.journalId }), /retry recovery only/)
  f.interruptRecovery(false)
  assert.deepEqual((await f.agent.retrieve(listing, { journalId: one.journalId })).response_body, { number: 1 })
  assert.deepEqual(f.counts, { signatures: 1, probes: 1, payments: 1, provider: 1, recovery: 2 })
})

test('storage outage and expired response keep the capability without executing or paying again', async () => {
  const f = fixture(); await f.ready(); const one = await f.agent.execute(listing)
  state.failApiCallRead = true
  await assert.rejects(f.agent.retrieve(listing, { purchaseId: 'purchase-1' }), /recovery failed/)
  state.failApiCallRead = false
  state.tables.api_calls[0].response_expires_at = '2020-01-01T00:00:00Z'
  assert.equal((await f.agent.retrieve(listing, { journalId: one.journalId })).response_body, null)
  assert.equal(f.counts.payments, 1); assert.equal(f.counts.provider, 1); assert.equal(f.counts.signatures, 1)
})

test('cross-wallet, cross-API and cross-origin journal access fail before recovery HTTP', async () => {
  const f = fixture(); await f.ready(); const one = await f.agent.execute(listing)
  const foreign = new MahsharPublicAgent(origin, { ...f.signer, address: bob.address }, f.journal, f.fetcher)
  await assert.rejects(foreign.retrieve(listing, { journalId: one.journalId }), /No capability retained/)
  await assert.rejects(f.agent.retrieve({ ...listing, id: 'other-api' }, { journalId: one.journalId }), /No capability retained/)
  const otherOrigin = new MahsharPublicAgent('https://other.test', f.signer, f.journal, f.fetcher)
  await assert.rejects(otherOrigin.retrieve(listing, { journalId: one.journalId }), /No capability retained/)
  assert.equal(f.counts.recovery, 0)
})

test('wrong-wallet capability is rejected while valid capability survives a malformed settlement acknowledgement', async () => {
  const f = fixture(); await f.ready(); f.mode('wrong-wallet')
  await assert.rejects(f.agent.execute(listing), AgentPurchaseError)
  f.mode('bad-ack')
  let id = ''
  try { await f.agent.execute(listing) } catch (e) { id = (e as AgentPurchaseError).journalId }
  assert.ok(id)
  assert.deepEqual((await f.agent.retrieve(listing, { journalId: id })).response_body, { number: 2 })
  assert.equal(f.counts.payments, 2)
})

test('HTTP 500 remains an ordinary recorded provider response with its capability; no compensation or retry', async () => {
  const f = fixture(); await f.ready(); f.mode('http500')
  const one = await f.agent.execute(listing)
  assert.equal(one.response.status, 500)
  const row = await f.journal.get(origin, wallet, apiId, { journalId: one.journalId })
  assert.equal(row?.state, 'recorded'); assert.equal(row?.deliveryState, 'FAILED_FINAL')
  assert.ok(row?.purchaseAccessToken); assert.equal(f.counts.payments, 1); assert.equal(f.counts.provider, 1)
  assert.equal((await f.agent.retrieve(listing, { journalId: one.journalId })).response_body, null,
    'existing recovery excludes unsuccessful response rows; the journal does not change that contract')
})

test('journal failure before dispatch stops payment, and failure after dispatch never resubmits', async () => {
  for (const after of [false, true]) {
    const memory = new MemoryCapabilityStore()
    const journal: PurchaseJournal = {
      get: (...args) => memory.get(...args),
      save: async row => {
        if (!after || row.purchaseAccessToken) throw Error('sensitive local storage failure')
        await memory.save(row)
      },
    }
    const f = fixture(journal); await f.ready()
    await assert.rejects(f.agent.execute(listing), error => error instanceof AgentPurchaseError
      && !error.message.includes('sensitive') && (after || error.message.includes('not submitted')))
    assert.equal(f.counts.payments, after ? 1 : 0); assert.equal(f.counts.signatures, 1)
  }
})

test('corrupt and legacy files, permissive modes, symlinks and an existing writer lock fail closed without overwriting', async () => {
  for (const kind of ['corrupt', 'legacy', 'permissions', 'symlink', 'lock']) await temporary(async path => {
    const value = kind === 'corrupt' ? '{private invalid json' : kind === 'legacy' ? '{"wallet:api":"legacy-secret"}' : '{"version":1,"purchases":[]}'
    const target = path + '.target'
    if (kind === 'symlink') { await writeFile(target, value, { mode: 0o600 }); await symlink(target, path) }
    else await writeFile(path, value, { mode: 0o600 })
    if (kind === 'permissions') await chmod(path, 0o644)
    if (kind === 'lock') await writeFile(path + '.lock', '', { mode: 0o600 })
    const f = fixture(new JsonPurchaseJournal(path)); await f.ready()
    await assert.rejects(f.agent.execute(listing), error => error instanceof AgentPurchaseError && error.message.includes('not submitted'))
    assert.equal(await readFile(path, 'utf8'), value); assert.equal(f.counts.payments, 0)
  })
})

test('journal identity and retained capability cannot be replaced or downgraded', async () => {
  const f = fixture(); await f.ready(); const one = await f.agent.execute(listing)
  const row = (await f.journal.get(origin, wallet, apiId, { journalId: one.journalId }))!
  await assert.rejects(f.journal.save({ ...row, wallet: bob.address.toLowerCase() }), /journal_unavailable/)
  await assert.rejects(f.journal.save({ ...row, purchaseAccessToken: undefined }), /journal_unavailable/)
  await assert.rejects(f.journal.save({ ...row, journalId: 'another-record' }), /journal_unavailable/)
  assert.deepEqual((await f.agent.retrieve(listing, { journalId: one.journalId })).response_body, { number: 1 })
})

test('conflicting stored identities reject reads, updates and submissions without changing a byte or signing', async () => {
  const seed = fixture(); await seed.ready()
  const one = await seed.agent.execute(listing), two = await seed.agent.execute(listing)
  const first = (await seed.journal.get(origin, wallet, apiId, { journalId: one.journalId }))!
  const second = (await seed.journal.get(origin, wallet, apiId, { journalId: two.journalId }))!
  const conflicts = [
    { ...second, journalId: first.journalId },
    structuredClone(first),
    { ...second, purchaseId: first.purchaseId },
    { ...second, attemptId: first.attemptId },
    { ...second, authorizationIdentity: first.authorizationIdentity },
    { ...second, wallet: bob.address.toLowerCase(), purchaseId: first.purchaseId },
    { ...second, apiId: 'another-api', attemptId: first.attemptId },
    { ...second, origin: 'https://other.test', journalId: first.journalId },
  ]
  for (const conflict of conflicts) await temporary(async path => {
    const original = Buffer.from(JSON.stringify({ version: 1, purchases: [first, conflict] }, null, 3) + '\n')
    await writeFile(path, original, { mode: 0o600 })
    const journal = new JsonPurchaseJournal(path)
    await assert.rejects(journal.get(origin, wallet, apiId, { journalId: first.journalId }), /journal_unavailable/)
    await assert.rejects(journal.get(origin, wallet, apiId, { journalId: 'unrelated-record' }), /journal_unavailable/)
    await assert.rejects(journal.save({ ...first, state: 'uncertain' }), /journal_unavailable/)
    assert.deepEqual(await readFile(path), original)
    const f = fixture(journal)
    await assert.rejects(f.agent.execute(listing), error => error instanceof AgentPurchaseError && error.message.includes('not submitted'))
    assert.deepEqual(f.counts, { signatures: 0, probes: 0, payments: 0, provider: 0, recovery: 0 })
    assert.deepEqual(await readFile(path), original)
    assert.deepEqual(await readdir(join(path, '..')), ['purchases.json'])
  })
})

test('server identities remain namespaced by origin while local journal IDs are globally unique', async () => temporary(async path => {
  const seed = fixture(); await seed.ready(); const one = await seed.agent.execute(listing)
  const first = (await seed.journal.get(origin, wallet, apiId, { journalId: one.journalId }))!
  const other = { ...first, origin: 'https://other.test', journalId: 'other-origin-record' }
  const journal = new JsonPurchaseJournal(path)
  await journal.save(first); await journal.save(other)
  assert.equal((await journal.get(origin, wallet, apiId, { purchaseId: first.purchaseId! }))?.journalId, first.journalId)
  assert.equal((await journal.get(other.origin, wallet, apiId, { attemptId: first.attemptId! }))?.journalId, other.journalId)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).purchases.length, 2)
}))

test('malformed or incomplete payment evidence fails before signing/network and cannot rewrite stored records', async () => {
  const seed = fixture(); await seed.ready(); const one = await seed.agent.execute(listing)
  const record = (await seed.journal.get(origin, wallet, apiId, { journalId: one.journalId }))!
  const payment = record.payment
  const invalid: unknown[] = [true, false, null, 1, 'payment evidence', [], {},
    { ...payment, network: '' }, { ...payment, network: 5042 },
    { ...payment, amountAtomic: 1100 }, { ...payment, amountAtomic: '-1' }, { ...payment, amountAtomic: '1.1' },
    { ...payment, amountAtomic: '1'.repeat(79) }, { ...payment, nonce: '0x12' }, { ...payment, nonce: 1 },
    { ...payment, nonce: '0x' + 'zz'.repeat(32) },
    { ...payment, validAfter: 0 }, { ...payment, validAfter: '-1' }, { ...payment, validAfter: '' },
    { ...payment, validBefore: null }, { ...payment, validBefore: '1.5' },
    { ...payment, asset: 'not-an-address' }, { ...payment, payTo: 1 },
    { ...payment, domain: true }, { ...payment, domain: null }, { ...payment, domain: [] }, { ...payment, domain: {} },
    { ...payment, domain: { ...payment.domain, name: '  ' } },
    { ...payment, domain: { ...payment.domain, version: 1 } },
    { ...payment, domain: { ...payment.domain, verifyingContract: '0x12' } },
    { ...payment, paymentSignature: 'synthetic-unexpected-field' },
    { ...payment, domain: { ...payment.domain, signature: 'synthetic-unexpected-field' } },
  ]
  for (const key of Object.keys(payment)) {
    const missing: Record<string, unknown> = { ...payment }; delete missing[key]; invalid.push(missing)
  }
  for (const key of Object.keys(payment.domain)) {
    const missing: Record<string, unknown> = { ...payment.domain }; delete missing[key]
    invalid.push({ ...payment, domain: missing })
  }
  for (const malformed of invalid) await temporary(async path => {
    const original = Buffer.from(JSON.stringify({ version: 1, purchases: [{ ...record, payment: malformed }] }, null, 3) + '\n')
    await writeFile(path, original, { mode: 0o600 })
    const journal = new JsonPurchaseJournal(path)
    await assert.rejects(journal.get(origin, wallet, apiId, { journalId: record.journalId }), /journal_unavailable/)
    // This path takes the writer lock and must validate existing evidence before replacing anything.
    await assert.rejects(journal.save(record), /journal_unavailable/)
    const f = fixture(journal); let requests = 0
    const agent = new MahsharPublicAgent(origin, f.signer, journal, async () => { requests++; throw Error('Network forbidden') })
    await assert.rejects(agent.execute(listing), error => error instanceof AgentPurchaseError && error.message.includes('not submitted'))
    assert.equal(requests, 0)
    assert.deepEqual(f.counts, { signatures: 0, probes: 0, payments: 0, provider: 0, recovery: 0 })
    assert.deepEqual(await readFile(path), original)
    assert.deepEqual(await readdir(join(path, '..')), ['purchases.json'])
    await assert.rejects(new MemoryCapabilityStore().save({ ...record, payment: malformed as never }), /journal_unavailable/)
  })
})

test('valid historical completed and pending evidence remains readable without renewing expired payment authorization', async () => temporary(async path => {
  const seed = fixture(); await seed.ready()
  const one = await seed.agent.execute(listing), two = await seed.agent.execute(listing)
  const first = (await seed.journal.get(origin, wallet, apiId, { journalId: one.journalId }))!
  const second = (await seed.journal.get(origin, wallet, apiId, { journalId: two.journalId }))!
  const historical = { ...first, createdAt: '2020-01-01T00:00:00.000Z', payment: { ...first.payment,
    validAfter: '0', validBefore: '1', domain: { ...first.payment.domain, name: 'Historical Gateway', version: '0' } } }
  const { purchaseAccessToken: _token, purchaseId: _purchase, attemptId: _attempt, ...evidence } = second
  const pending = { ...evidence, state: 'uncertain' as const, payment: { ...second.payment, validAfter: '0', validBefore: '1' } }
  const original = Buffer.from(JSON.stringify({ version: 1, purchases: [historical, pending] }, null, 2) + '\n')
  await writeFile(path, original, { mode: 0o600 })
  const journal = new JsonPurchaseJournal(path)
  assert.deepEqual(await journal.get(origin, wallet, apiId, { journalId: historical.journalId }), historical)
  assert.deepEqual(await journal.get(origin, wallet, apiId, { journalId: pending.journalId }), pending)
  const before = { ...seed.counts }
  const restarted = new MahsharPublicAgent(origin, seed.signer, journal, seed.fetcher)
  assert.deepEqual((await restarted.retrieve(listing, { journalId: historical.journalId })).response_body, { number: 1 })
  assert.equal(seed.counts.signatures, before.signatures); assert.equal(seed.counts.payments, before.payments)
  assert.equal(seed.counts.provider, before.provider); assert.equal(seed.counts.recovery, before.recovery + 1)
  assert.deepEqual(await readFile(path), original)
}))

test('a stale writer lock blocks new submissions but an already durable capability remains recoverable', async () => temporary(async path => {
  const f = fixture(new JsonPurchaseJournal(path)); await f.ready()
  const one = await f.agent.execute(listing)
  await writeFile(path + '.lock', '', { mode: 0o600 })
  await assert.rejects(f.agent.execute(listing), error => error instanceof AgentPurchaseError && error.message.includes('not submitted'))
  const restarted = new MahsharPublicAgent(origin, f.signer, new JsonPurchaseJournal(path), f.fetcher)
  assert.deepEqual((await restarted.retrieve(listing, { journalId: one.journalId })).response_body, { number: 1 })
  assert.equal(f.counts.payments, 1); assert.equal(f.counts.provider, 1)
}))

test('no authorization or capability is logged; untrusted interrupted-body errors are sanitized', async () => {
  const messages: unknown[] = [], previous = [console.log, console.warn, console.error]
  console.log = console.warn = console.error = (...args) => { messages.push(args) }
  try {
    const f = fixture(); await f.ready(); f.mode('interrupted')
    await assert.rejects(f.agent.execute(listing), error => error instanceof AgentPurchaseError
      && !error.message.includes('synthetic lost body') && !error.message.includes('purchase_access_token'))
    assert.deepEqual(messages, [])
  } finally { [console.log, console.warn, console.error] = previous }
})

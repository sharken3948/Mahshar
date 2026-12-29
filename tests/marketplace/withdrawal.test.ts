import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { NextRequest } from 'next/server'
import { alice, bob, origin, reset, sessionHeaders, state } from './fixtures'
import { buildConfirmMessage, buildWithdrawMessage } from '../../src/lib/withdraw-auth-message'
import { POST as withdraw } from '../../src/app/api/seller/withdraw/route'
import { POST as confirm } from '../../src/app/api/seller/withdraw/confirm/route'
import { resetWithdrawalState, withdrawalState } from './withdrawal-register.mjs'

beforeEach(() => { reset(); resetWithdrawalState() })

function request(path: string, body: unknown, session: typeof alice | typeof bob | null = alice) {
  return new NextRequest(origin + path, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(session ? sessionHeaders(session) : {}) },
    body: JSON.stringify(body),
  })
}

test('withdrawal requires both the owner session and a fresh withdrawal signature', async () => {
  const signed = await withdrawalBody()
  assert.equal((await withdraw(request('/api/seller/withdraw', signed, null))).status, 401)
  assert.equal((await withdraw(request('/api/seller/withdraw', signed, bob))).status, 403)
  assert.equal((await withdraw(request('/api/seller/withdraw', { seller_wallet: alice.address, amount_usdc: 1 }))).status, 401)
  assert.equal(state.tables.withdraw_used_nonces.length, 0)
})

async function withdrawalBody(options: { wallet?: string; amount?: number; nonce?: string; signer?: typeof alice } = {}) {
  const seller_wallet = options.wallet ?? alice.address
  const amount_usdc = options.amount ?? 1
  const timestamp = new Date().toISOString()
  const nonce = options.nonce ?? 'withdraw-fixture'
  const message = buildWithdrawMessage({ sellerWallet: seller_wallet, amountUsdc: amount_usdc.toFixed(6), timestamp, nonce })
  const signature = await (options.signer ?? alice).signMessage({ message })
  return { seller_wallet, amount_usdc, timestamp, nonce, signature }
}

async function confirmationBody(options: { wallet?: string; withdrawalId?: string; nonce?: string; signer?: typeof alice } = {}) {
  const seller_wallet = options.wallet ?? alice.address
  const withdrawal_id = options.withdrawalId ?? 'withdrawal-fixture'
  const timestamp = new Date().toISOString()
  const nonce = options.nonce ?? 'confirm-fixture'
  const message = buildConfirmMessage({ sellerWallet: seller_wallet, withdrawalId: withdrawal_id, timestamp, nonce })
  const signature = await (options.signer ?? alice).signMessage({ message })
  return { withdrawal_id, seller_wallet, timestamp, nonce, signature }
}

test('withdrawal requires an amount-bound signature and does not consume an invalid proof', async () => {
  const signed = await withdrawalBody({ amount: 1 })
  const response = await withdraw(request('/api/seller/withdraw', { ...signed, amount_usdc: 2 }))
  assert.equal(response.status, 401)
  assert.equal(state.tables.withdraw_used_nonces.length, 0)
})

test('withdrawal consumes a valid nonce before seller accounting and rejects replay', async () => {
  const body = await withdrawalBody()
  const first = await withdraw(request('/api/seller/withdraw', body))
  assert.equal(first.status, 400)
  assert.equal((await first.json()).error, 'Insufficient withdrawable balance.')
  assert.equal(state.tables.withdraw_used_nonces.length, 1)

  const replay = await withdraw(request('/api/seller/withdraw', body))
  assert.equal(replay.status, 401)
  assert.equal((await replay.json()).error, 'Nonce has already been used.')
})

test('withdrawal rejects a signature from a wallet other than the claimed seller', async () => {
  const body = await withdrawalBody({ wallet: alice.address, signer: bob })
  const response = await withdraw(request('/api/seller/withdraw', body))
  assert.equal(response.status, 401)
  assert.equal(state.tables.withdraw_used_nonces.length, 0)
})

test('withdrawal confirmation preserves nonce replay and row ownership protection', async () => {
  state.tables.seller_withdrawals.push({ id: 'withdrawal-fixture', seller_wallet: bob.address, status: 'pending_mint' })
  const body = await confirmationBody()

  const first = await confirm(request('/api/seller/withdraw/confirm', body))
  assert.equal(first.status, 403)
  assert.equal((await first.json()).error, 'Withdrawal does not belong to this seller')
  assert.equal(state.tables.withdraw_used_nonces.length, 1)

  const replay = await confirm(request('/api/seller/withdraw/confirm', body))
  assert.equal(replay.status, 401)
  assert.equal((await replay.json()).error, 'Nonce has already been used.')
})

function fundSeller(amount = 5) {
  state.tables.api_listings.push({ id: 'seller-api', seller_wallet: alice.address.toLowerCase() })
  state.tables.purchases.push({ id: 'seller-purchase', api_id: 'seller-api', seller_share_usdc: amount })
}

test('failure before transfer submission safely releases the reservation', async () => {
  fundSeller(); withdrawalState.gasPriceFails = true
  const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: 'pre-submit-failure' })))
  assert.equal(response.status, 503)
  assert.equal(withdrawalState.transferCalls, 0)
  assert.equal(state.tables.seller_withdrawals[0].status, 'expired')
})

test('ambiguous Gateway outcomes remain locked and are never automatically resubmitted', async () => {
  for (const mode of ['timeout', '500', 'malformed', 'success-false']) {
    reset(); resetWithdrawalState(); fundSeller(1); withdrawalState.transferMode = mode
    const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: `ambiguous-${mode}` })))
    assert.equal(response.status, 502, mode)
    const row = state.tables.seller_withdrawals[0]
    assert.equal(row.status, 'submission_unknown', mode)
    assert.equal(withdrawalState.transferCalls, 1, mode)

    const retry = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: `retry-${mode}` })))
    assert.equal(retry.status, 400, mode)
    assert.equal(withdrawalState.transferCalls, 1, mode)
    const recovery = await confirm(request('/api/seller/withdraw/confirm', await confirmationBody({
      withdrawalId: row.id, nonce: `confirm-${mode}`,
    })))
    assert.equal(recovery.status, 409, mode)
    assert.equal(withdrawalState.transferCalls, 1, mode)
  }
})

test('explicit validation rejection proves non-execution and releases the reservation', async () => {
  fundSeller(); withdrawalState.transferMode = 'rejected'
  const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: 'definite-rejection' })))
  assert.equal(response.status, 502)
  assert.equal(state.tables.seller_withdrawals[0].status, 'expired')
  assert.equal(withdrawalState.mintCalls, 0)
})

test('queryable confirmed failure releases an unknown reservation without replaying transfer', async () => {
  fundSeller(); withdrawalState.transferMode = 'malformed-with-id'
  await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: 'queryable-unknown' })))
  const row = state.tables.seller_withdrawals[0]
  assert.equal(row.status, 'submission_unknown')
  withdrawalState.transferMode = 'status-failed'
  const response = await confirm(request('/api/seller/withdraw/confirm', await confirmationBody({
    withdrawalId: row.id, nonce: 'confirm-failed-transfer',
  })))
  assert.equal(response.status, 502)
  assert.equal(row.status, 'expired')
  assert.equal(withdrawalState.transferCalls, 1)
  assert.equal(withdrawalState.statusCalls, 1)
  assert.equal(withdrawalState.mintCalls, 0)
})

test('the same confirmation proof can resume a pending reconciliation without duplicating transfer or mint', async () => {
  fundSeller()
  state.tables.seller_withdrawals.push({
    id: 'withdrawal-fixture', seller_wallet: alice.address.toLowerCase(), status: 'submission_unknown',
    gateway_transfer_id: 'transfer-fixture', mint_tx_hash: null, attestation: null, attestation_signature: null,
  })
  withdrawalState.transferMode = 'status-pending'
  const body = await confirmationBody({ nonce: 'pending-confirmation-retry' })
  const pending = await confirm(request('/api/seller/withdraw/confirm', body))
  assert.equal(pending.status, 202)
  assert.equal(withdrawalState.transferCalls, 0)
  assert.equal(withdrawalState.mintCalls, 0)

  withdrawalState.transferMode = 'success'
  const completed = await confirm(request('/api/seller/withdraw/confirm', body))
  assert.equal(completed.status, 200)
  assert.equal((await completed.json()).status, 'minted')
  assert.equal(withdrawalState.transferCalls, 0)
  assert.equal(withdrawalState.statusCalls, 2)
  assert.equal(withdrawalState.mintCalls, 1)
})

test('confirmed success mints exactly once and repeated confirmation is idempotent', async () => {
  fundSeller()
  const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: 'successful-withdrawal' })))
  assert.equal(response.status, 200)
  const row = state.tables.seller_withdrawals[0]
  assert.equal(row.status, 'minted')
  assert.equal(withdrawalState.transferCalls, 1)
  assert.equal(withdrawalState.mintCalls, 1)

  const body = await confirmationBody({ withdrawalId: row.id, nonce: 'idempotent-confirm' })
  for (let attempt = 0; attempt < 2; attempt++) {
    const repeated = await confirm(request('/api/seller/withdraw/confirm', body))
    assert.equal(repeated.status, 200)
    assert.equal((await repeated.json()).status, 'minted')
  }
  assert.equal(withdrawalState.transferCalls, 1)
  assert.equal(withdrawalState.mintCalls, 1)
})

const bytes32 = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`
const arcUsdc = bytes32('0x3600000000000000000000000000000000000000')
const gatewayWallet = bytes32('0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE')
const unavailable = 'This amount is not available for payout right now. Nothing was sent. Try a smaller amount or try again later.'
// The fixture withdraws 1 USDC and its fake Arc gas costs 0.000168 USDC.
const payout = '999832'

function assertBurnRequest(expected: { sourceDomain: number; sourceToken: string; maxFee: string }) {
  assert.equal(withdrawalState.burnRequests.length, 1)
  const { burnIntent } = withdrawalState.burnRequests[0]
  const { salt, sourceDepositor, ...spec } = burnIntent.spec
  assert.match(salt, /^0x[0-9a-f]{64}$/)
  assert.deepEqual({ ...burnIntent, spec }, {
    maxBlockHeight: (BigInt(2) ** BigInt(256) - BigInt(1)).toString(), maxFee: expected.maxFee,
    spec: {
      version: 1, sourceDomain: expected.sourceDomain, destinationDomain: 26,
      sourceContract: gatewayWallet, destinationContract: bytes32('0x2222222d7164433c4C09B0b0D809a9b52C04C205'),
      sourceToken: expected.sourceToken, destinationToken: arcUsdc,
      destinationRecipient: bytes32(alice.address), sourceSigner: sourceDepositor, destinationCaller: sourceDepositor,
      value: payout, hookData: '0x',
    },
  })
  assert.deepEqual(state.tables.seller_withdrawals[0].burn_intent, burnIntent)
}

test('a payout the Arc balance covers burns on Arc exactly as before and never reads Base or Polygon', async () => {
  for (const arc of ['100.000000', '0.999832']) {
    reset(); resetWithdrawalState(); fundSeller()
    withdrawalState.balances = { 26: arc, 6: '100.000000', 7: '100.000000' }
    const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: `arc-covers-${arc}` })))
    assert.equal(response.status, 200)
    assert.deepEqual(withdrawalState.balanceReads, [26])
    assertBurnRequest({ sourceDomain: 26, sourceToken: arcUsdc, maxFee: '2010000' })
  }
})

test('a payout Arc cannot cover burns on Base without reading Polygon and still mints on Arc', async () => {
  fundSeller(); withdrawalState.balances = { 26: '0.999831', 6: '1.049832', 7: '100.000000' }
  const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: 'base-covers' })))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).status, 'minted')
  assert.deepEqual(withdrawalState.balanceReads, [26, 6])
  assertBurnRequest({ sourceDomain: 6, sourceToken: bytes32('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), maxFee: '50000' })
  assert.equal(withdrawalState.mintCalls, 1)
  assert.equal(state.tables.seller_withdrawals[0].network_id, 'eip155:5042')
})

test('a payout only Polygon covers burns on Polygon and still mints on Arc', async () => {
  fundSeller(); withdrawalState.balances = { 26: '0.999831', 6: '1.049831', 7: '1.049832' }
  const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: 'polygon-covers' })))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).status, 'minted')
  assert.deepEqual(withdrawalState.balanceReads, [26, 6, 7])
  assertBurnRequest({ sourceDomain: 7, sourceToken: bytes32('0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'), maxFee: '50000' })
  assert.equal(withdrawalState.mintCalls, 1)
  assert.equal(state.tables.seller_withdrawals[0].network_id, 'eip155:5042')
})

test('a payout no network covers alone, including the Base and Polygon fee reserves, sends nothing', async () => {
  for (const [name, balances] of Object.entries({
    'reserve-short': { 26: '0.000000', 6: '1.049831', 7: '1.049831' },
    'all-short': { 26: '0.600000', 6: '0.600000', 7: '0.600000' },
  })) {
    reset(); resetWithdrawalState(); fundSeller(); withdrawalState.balances = balances
    const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: name })))
    assert.equal(response.status, 409, name)
    assert.equal((await response.json()).error, unavailable)
    assert.equal(state.tables.seller_withdrawals[0].status, 'expired', name)
    assert.deepEqual(withdrawalState.balanceReads, [26, 6, 7])
    assert.equal(withdrawalState.transferCalls, 0); assert.equal(withdrawalState.mintCalls, 0)
  }
})

test('an unreadable Base or Polygon balance releases the reservation and sends nothing', async () => {
  for (const [name, balances, reads] of [
    ['base-http-error', { 26: '0.000000', 6: null, 7: '100.000000' }, [26, 6]],
    ['base-invalid-value', { 26: '0.000000', 6: 'unknown', 7: '100.000000' }, [26, 6]],
    ['polygon-http-error', { 26: '0.000000', 6: '0.000000', 7: null }, [26, 6, 7]],
    ['polygon-invalid-value', { 26: '0.000000', 6: '0.000000', 7: 'unknown' }, [26, 6, 7]],
  ] as const) {
    reset(); resetWithdrawalState(); fundSeller(); withdrawalState.balances = balances
    const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: name })))
    assert.equal(response.status, 503, name)
    assert.deepEqual(withdrawalState.balanceReads, reads, name)
    assert.equal(state.tables.seller_withdrawals[0].status, 'expired', name)
    assert.equal(withdrawalState.transferCalls, 0); assert.equal(withdrawalState.mintCalls, 0)
  }
})

test('a rejected or unclear request is never sent twice, from Arc, Base or Polygon', async () => {
  for (const [source, domain, balances] of [
    ['base', 6, { 26: '0.000000', 6: '100.000000', 7: '100.000000' }],
    ['polygon', 7, { 26: '0.000000', 6: '0.000000', 7: '100.000000' }],
    ['arc', 26, { 26: '100.000000', 6: '100.000000', 7: '100.000000' }],
  ] as const) {
    for (const [mode, status] of [['rejected', 'expired'], ['timeout', 'submission_unknown'], ['500', 'submission_unknown']] as const) {
      reset(); resetWithdrawalState(); fundSeller(1); withdrawalState.balances = balances; withdrawalState.transferMode = mode
      const response = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: `${source}-${mode}` })))
      assert.equal(response.status, 502, `${source} ${mode}`)
      assert.equal(state.tables.seller_withdrawals[0].status, status, `${source} ${mode}`)
      assert.equal(withdrawalState.transferCalls, 1); assert.equal(withdrawalState.mintCalls, 0)
      assert.equal(withdrawalState.burnRequests[0].burnIntent.spec.sourceDomain, domain)
      if (status === 'expired') continue
      const retry = await withdraw(request('/api/seller/withdraw', await withdrawalBody({ nonce: `${source}-${mode}-retry` })))
      assert.equal(retry.status, 400)
      assert.equal(withdrawalState.transferCalls, 1)
    }
  }
})

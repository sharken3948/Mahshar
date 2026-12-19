import { createHash, randomUUID } from 'node:crypto'
import { MemoryPurchaseJournal, type PurchaseJournal, type PurchaseIdentity, type PurchaseRecord } from './mahshar-agent-journal.mjs'

// Kept as an export for existing example imports; storage now requires an exact identity.
export { MemoryPurchaseJournal as MemoryCapabilityStore }
export type { PurchaseJournal, PurchaseIdentity, PurchaseRecord }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const safeId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value)

function capabilityPurchase(token: unknown, apiId: string, wallet: string) {
  if (typeof token !== 'string' || token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw Error('invalid_purchase_capability')
  // Scope consistency only. The existing server remains the cryptographic verifier.
  const claims = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'))
  if (claims.version !== 1 || claims.apiId !== apiId || claims.buyerWallet !== wallet.toLowerCase() || !safeId(claims.purchaseId)) {
    throw Error('invalid_purchase_capability')
  }
  return claims.purchaseId as string
}

export class AgentPurchaseError extends Error {
  constructor(readonly journalId: string, beforeSubmission = false) {
    super(beforeSubmission ? 'Purchase journal unavailable; payment was not submitted.'
      : 'Purchase outcome requires review. Use exact capability recovery if retained; do not make another payment or automatically repeat execution.')
    this.name = 'AgentPurchaseError'
  }
}

export type PublicAgentListing = {
  id: string
  name: string
  price_per_call_usdc: number
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  proxy_url: string
  proxy_style: 'path' | 'envelope'
  request: {
    outer_method: string
    body: { supported: boolean; required: boolean | null; example: unknown }
    dynamic_path: { supported: boolean; transport: string | null }
    query_parameters: Array<{ name?: string; enum?: string[] }>
  }
}

export type AgentSigner = {
  address: `0x${string}`
  signTypedData(input: {
    domain: { name: string; version: string; chainId: number; verifyingContract: `0x${string}` }
    types: Record<string, Array<{ name: string; type: string }>>
    primaryType: 'TransferWithAuthorization'
    message: Record<string, string | bigint>
  }): Promise<`0x${string}`>
}

type PaymentRequirement = {
  scheme: string
  network: string
  asset: string
  amount: string
  payTo: string
  maxTimeoutSeconds: number
  extra: { name: string; version: string; verifyingContract: string }
}

type PaymentRequired = {
  x402Version: number
  resource: Record<string, unknown>
  accepts: PaymentRequirement[]
}

export class MahsharPublicAgent {
  private paymentRecipient: string | null = null
  private paymentDomain: { name: string; version: string; verifyingContract: string } | null = null

  constructor(
    readonly baseUrl: string,
    readonly signer: AgentSigner,
    readonly journal: PurchaseJournal,
    readonly fetcher: typeof fetch = fetch,
    readonly maxListingPriceUsdc = 0.001,
  ) {
    const url = new URL(baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/') {
      throw new Error('MAHSHAR_BASE_URL must be an origin URL')
    }
  }

  private url(pathOrUrl: string) { return new URL(pathOrUrl, this.baseUrl).toString() }

  async discover(): Promise<{ openapi: string; catalog: Record<string, unknown>; listings: PublicAgentListing[] }> {
    const response = await this.fetcher(this.url('/api/agent/discover'))
    if (!response.ok) throw new Error(`Discovery failed (${response.status})`)
    const catalog = await response.json() as Record<string, unknown>
    const openapiUrl = catalog.openapi_url
    if (typeof openapiUrl !== 'string') throw new Error('Discovery omitted openapi_url')
    const openapiResponse = await this.fetcher(this.url(openapiUrl))
    if (!openapiResponse.ok) throw new Error(`OpenAPI fetch failed (${openapiResponse.status})`)
    const openapi = await openapiResponse.text()
    if (!/^openapi:\s*3\./m.test(openapi)) throw new Error('Invalid OpenAPI document')
    const listings = catalog.apis
    if (!Array.isArray(listings)) throw new Error('Discovery omitted apis[]')
    const paymentRecipient = catalog.payment_recipient
    const paymentDomain = catalog.payment_domain as Record<string, unknown> | undefined
    if (typeof paymentRecipient !== 'string' || !/^0x[\da-f]{40}$/i.test(paymentRecipient)) {
      throw new Error('Discovery omitted a valid payment_recipient')
    }
    if (!paymentDomain || typeof paymentDomain.name !== 'string' || typeof paymentDomain.version !== 'string' ||
      typeof paymentDomain.verifyingContract !== 'string' || !/^0x[\da-f]{40}$/i.test(paymentDomain.verifyingContract)) {
      throw new Error('Discovery omitted a valid payment_domain')
    }
    this.paymentRecipient = paymentRecipient
    this.paymentDomain = { name: paymentDomain.name, version: paymentDomain.version, verifyingContract: paymentDomain.verifyingContract }
    return { openapi, catalog, listings: listings as PublicAgentListing[] }
  }

  select(listings: PublicAgentListing[], style: 'path' | 'envelope') {
    const listing = listings.find(item => item.proxy_style === style && item.price_per_call_usdc <= this.maxListingPriceUsdc)
    if (!listing) throw new Error(`No ${style} listing at or below ${this.maxListingPriceUsdc} USDC`)
    return listing
  }

  selectControlledFailure(listings: PublicAgentListing[]) {
    const listing = listings.find(item => item.proxy_style === 'envelope' && item.request.dynamic_path.supported &&
      item.price_per_call_usdc <= this.maxListingPriceUsdc && item.request.query_parameters.some(parameter =>
        parameter.name === 'mode' && parameter.enum?.includes('server-error')))
    if (!listing) throw new Error('No controlled-failure listing is declared by discovery')
    return listing
  }

  buildRequest(listing: PublicAgentListing, options: { body?: unknown; path?: string } = {}) {
    const upstreamBody = options.body ?? listing.request.body.example
    if (listing.proxy_style === 'path') {
      return {
        url: this.url(listing.proxy_url),
        init: {
          method: listing.method,
          headers: new Headers(upstreamBody !== null && upstreamBody !== undefined ? { 'Content-Type': 'application/json' } : undefined),
          ...(listing.method !== 'GET' && upstreamBody !== null && upstreamBody !== undefined
            ? { body: JSON.stringify(upstreamBody) } : {}),
        } satisfies RequestInit,
      }
    }
    const envelope: Record<string, unknown> = {
      api_id: listing.id,
      buyer_wallet: this.signer.address,
      method: listing.method,
    }
    if (options.path) envelope.path = options.path
    if (listing.method !== 'GET' && upstreamBody !== null && upstreamBody !== undefined) envelope.body = upstreamBody
    return {
      url: this.url(listing.proxy_url),
      init: { method: 'POST', headers: new Headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(envelope) } satisfies RequestInit,
    }
  }

  async probe(request: { url: string; init: RequestInit }) {
    const response = await this.fetcher(request.url, request.init)
    if (response.status !== 402) throw new Error(`Expected 402 probe, received ${response.status}`)
    const header = response.headers.get('payment-required')
    if (!header) throw new Error('402 omitted PAYMENT-REQUIRED')
    const challenge = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as PaymentRequired
    if (challenge.x402Version !== 2 || !Array.isArray(challenge.accepts)) throw new Error('Unsupported x402 challenge')
    const accepted = challenge.accepts.find(item => item.network === 'eip155:5042')
    if (!accepted || accepted.scheme !== 'exact') throw new Error('Arc Mainnet exact payment is not offered')
    if (!this.paymentRecipient || !this.paymentDomain) throw new Error('Discovery must be completed before payment')
    if (accepted.asset.toLowerCase() !== '0x3600000000000000000000000000000000000000') throw new Error('Unexpected payment asset')
    if (!/^0x[\da-f]{40}$/i.test(accepted.payTo) || !/^0x[\da-f]{40}$/i.test(accepted.extra?.verifyingContract)) throw new Error('Invalid payment destination')
    if (accepted.payTo.toLowerCase() !== this.paymentRecipient.toLowerCase()) throw new Error('Payment destination differs from discovery')
    if (accepted.extra.name !== this.paymentDomain.name || accepted.extra.version !== this.paymentDomain.version ||
      accepted.extra.verifyingContract.toLowerCase() !== this.paymentDomain.verifyingContract.toLowerCase()) {
      throw new Error('Payment domain differs from discovery')
    }
    if (!/^\d+$/.test(accepted.amount) || BigInt(accepted.amount) <= BigInt(0)) throw new Error('Invalid payment amount')
    const maxBuyerAtomic = BigInt(Math.ceil(this.maxListingPriceUsdc * 1.1 * 1_000_000))
    if (BigInt(accepted.amount) > maxBuyerAtomic) throw new Error('Payment exceeds live-test ceiling')
    if (!Number.isInteger(accepted.maxTimeoutSeconds) || accepted.maxTimeoutSeconds < 60) throw new Error('Invalid payment expiry')
    return { challenge, accepted }
  }

  async paymentSignature(challenge: PaymentRequired, accepted: PaymentRequirement) {
    const now = Math.floor(Date.now() / 1000)
    const bytes = new Uint8Array(32); crypto.getRandomValues(bytes)
    const nonce = `0x${Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')}`
    const authorization = {
      from: this.signer.address, to: accepted.payTo, value: accepted.amount,
      // Installed Circle batching requires at least seven days of authorization
      // validity; the resource maxTimeoutSeconds is not that validity window.
      validAfter: String(now - 600), validBefore: String(now + 604900), nonce,
    }
    const signature = await this.signer.signTypedData({
      domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: 5042,
        verifyingContract: accepted.extra.verifyingContract as `0x${string}` },
      types: { TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      ] },
      primaryType: 'TransferWithAuthorization',
      message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
    })
    return Buffer.from(JSON.stringify({ x402Version: 2, payload: { authorization, signature },
      resource: challenge.resource, accepted })).toString('base64')
  }

  async execute(listing: PublicAgentListing, options: { body?: unknown; path?: string } = {}) {
    if (listing.price_per_call_usdc > this.maxListingPriceUsdc) throw new Error('Listing exceeds live-test ceiling')
    const request = this.buildRequest(listing, options)
    const journalId = randomUUID()
    // Validate existing state before signing; save revalidates it under the writer lock.
    try {
      if (await this.journal.get(new URL(this.baseUrl).origin, this.signer.address, listing.id, { journalId })) {
        throw Error('journal_identity_exists')
      }
    } catch { throw new AgentPurchaseError(journalId, true) }
    const { challenge, accepted } = await this.probe(request)
    let paymentSignature: string
    try { paymentSignature = await this.paymentSignature(challenge, accepted) }
    catch { throw new Error('Payment authorization failed; payment was not submitted.') }
    const authorization = JSON.parse(Buffer.from(paymentSignature, 'base64').toString('utf8')).payload.authorization
    let record: PurchaseRecord = {
      version: 1, journalId, origin: new URL(this.baseUrl).origin,
      wallet: this.signer.address.toLowerCase(), apiId: listing.id, createdAt: new Date().toISOString(),
      authorizationIdentity: hash(paymentSignature),
      requestFingerprint: hash([request.url, request.init.method, request.init.body ?? null]),
      payment: { network: accepted.network, amountAtomic: accepted.amount, nonce: authorization.nonce,
        validAfter: authorization.validAfter, validBefore: authorization.validBefore, asset: accepted.asset,
        payTo: accepted.payTo, domain: { name: accepted.extra.name, version: accepted.extra.version,
          verifyingContract: accepted.extra.verifyingContract } },
      state: 'submitting',
    }
    try { await this.journal.save(record) }
    catch { throw new AgentPurchaseError(record.journalId, true) }
    const headers = new Headers(request.init.headers); headers.set('Payment-Signature', paymentSignature)
    try {
      const paid = await this.fetcher(request.url, { ...request.init, headers })
      record = { ...record, httpStatus: paid.status }
      let settlement: { success?: boolean; network?: string; transaction?: string; payer?: string } | undefined
      try {
        settlement = JSON.parse(Buffer.from(paid.headers.get('payment-response') ?? '', 'base64').toString('utf8'))
        if (settlement?.success !== true || settlement.network !== accepted.network
          || settlement.payer?.toLowerCase() !== record.wallet || typeof settlement.transaction !== 'string') settlement = undefined
      } catch { settlement = undefined }
      if (settlement) record = { ...record, settlementReference: settlement.transaction }
      const data = await paid.json() as Record<string, unknown>
      const purchaseId = capabilityPurchase(data.purchase_access_token, listing.id, record.wallet)
      if (!safeId(data.attemptId) || data.purchaseId !== undefined && data.purchaseId !== purchaseId) throw Error('invalid_purchase_identity')
      record = { ...record, purchaseId, attemptId: data.attemptId,
        purchaseAccessToken: data.purchase_access_token as string,
        ...(Object.hasOwn(data, 'response') && { responseFingerprint: hash(data.response) }),
        ...(typeof data.delivery_state === 'string' && { deliveryState: data.delivery_state }),
        state: settlement ? 'recorded' : 'uncertain' }
      // Retain a scoped capability even when optional acknowledgement validation fails.
      await this.journal.save(record)
      if (!settlement) throw Error('invalid_settlement_acknowledgement')
      return { request, paymentSignature, response: paid, data, settlement, journalId: record.journalId }
    } catch {
      record = { ...record, state: 'uncertain' }
      await this.journal.save(record).catch(() => undefined)
      throw new AgentPurchaseError(record.journalId)
    }
  }

  async retrieve(listing: PublicAgentListing, identity: PurchaseIdentity) {
    let record: PurchaseRecord | null
    try { record = await this.journal.get(new URL(this.baseUrl).origin, this.signer.address, listing.id, identity) }
    catch { throw new Error('Exact purchase journal lookup failed; no request was sent.') }
    const capability = record?.purchaseAccessToken
    if (!record || !capability) throw new Error('No capability retained for this exact purchase; manual review required. Do not make another payment.')
    try {
      if (capabilityPurchase(capability, listing.id, this.signer.address) !== record.purchaseId) throw Error('purchase_scope_mismatch')
      const url = new URL('/api/calls/last-response', this.baseUrl)
      url.searchParams.set('api_id', listing.id); url.searchParams.set('buyer_wallet', this.signer.address)
      const response = await this.fetcher(url, { headers: { 'x-mahshar-purchase-access': capability } })
      if (!response.ok) throw new Error(`Purchase retrieval failed (${response.status})`)
      return await response.json()
    } catch { throw new Error('Exact purchased-response recovery failed; retry recovery only. Do not make another payment or repeat execution.') }
  }

  async replay(execution: Awaited<ReturnType<MahsharPublicAgent['execute']>>) {
    // Existing deliberate test utility only; journal/recovery paths never invoke it.
    try {
      const headers = new Headers(execution.request.init.headers); headers.set('Payment-Signature', execution.paymentSignature)
      const response = await this.fetcher(execution.request.url, { ...execution.request.init, headers })
      const paymentResponse = response.headers.get('payment-response')
      if (!paymentResponse) throw new Error('Replay omitted PAYMENT-RESPONSE')
      const settlement = JSON.parse(Buffer.from(paymentResponse, 'base64').toString('utf8')) as { transaction?: string }
      if (settlement.transaction !== execution.settlement.transaction) throw new Error('Replay changed settlement identity')
      const data = await response.json() as Record<string, unknown>
      if (data.attemptId !== execution.data.attemptId) throw new Error('Replay changed settlement attempt')
      return { response, data, settlement }
    } catch { throw new Error('Explicit replay failed; no automatic retry was attempted.') }
  }
}

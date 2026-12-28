import { BatchFacilitatorClient } from '@circle-fin/x402-batching/server'
import { NextRequest, NextResponse } from 'next/server'
import { parsePayment, settleDurably, type SettlementResult } from '@/lib/payments/settlement'
import { settlementStorageReady, settlementStore } from '@/lib/payments/server'
import { ARC_MAINNET } from '@/lib/arc'
import { encodePaymentResponseHeader } from '@x402/core/http'
import type { Network } from '@x402/core/types'
import { marketplaceOrigin } from '@/lib/marketplace/server'
import { verifyPlatformWalletConfiguration } from '@/lib/platform-wallet-config'
import { BUYER_PLATFORM_FEE_RATE, marketplacePriceAmounts } from '@/lib/payments/marketplace-price'
import type { BazaarExtension } from '@/lib/marketplace/bazaar-extension'

// USDC decimals are 6 on every supported chain — kept as a constant here
// because reading decimals() at request time would add an RPC round-trip to
// every 402 response with no real safety benefit for a fixed asset.
const USDC_DECIMALS = 6

type NetworkId = 'eip155:5042' | 'eip155:8453'
type ChainConfig = {
  usdc: `0x${string}`
  gatewayWallet: `0x${string}`
  gatewayMinter?: `0x${string}`
  gatewayDomain: number
  facilitatorUrl: string
  gatewayClientChain: 'arc' | 'base'
}

const CHAINS: Record<NetworkId, ChainConfig> = {
  'eip155:5042': {
    usdc: ARC_MAINNET.usdcAddress,
    gatewayWallet: ARC_MAINNET.gatewayWallet,
    gatewayMinter: '0x2222222d7164433c4C09B0b0D809a9b52C04C205',
    gatewayDomain: ARC_MAINNET.gatewayDomain,
    facilitatorUrl: 'https://gateway-api.circle.com',
    gatewayClientChain: 'arc',
  },
  'eip155:8453': {
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    gatewayWallet: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE',
    gatewayMinter: '0x2222222d7164433c4C09B0b0D809a9b52C04C205',
    gatewayDomain: 6,
    facilitatorUrl: 'https://gateway-api.circle.com',
    gatewayClientChain: 'base',
  },
}

// Every network a past payment may have used; Arc stays first.
const KNOWN_NETWORKS: NetworkId[] = ['eip155:5042', 'eip155:8453']

/** Networks open for new payments. Arc is always on; unknown values are ignored. */
function enabledNetworks(): NetworkId[] {
  const requested = (process.env.PAYMENT_NETWORKS ?? '').split(',').map(value => value.trim())
  return KNOWN_NETWORKS.filter(network => network === 'eip155:5042' || requested.includes(network))
}

const platformWallet = verifyPlatformWalletConfiguration()
const PLATFORM_ADDRESS = platformWallet.address
export const PLATFORM_PRIVATE_KEY = platformWallet.privateKey

const facilitators = new Map<NetworkId, BatchFacilitatorClient>()
function facilitatorFor(networkId: NetworkId): BatchFacilitatorClient {
  let f = facilitators.get(networkId)
  if (!f) {
    // Arc Mainnet is behind the X-ARC-PRIVATE-MAINNET-ENABLED header until Circle's public GA;
    // without it, verify/settle against gateway-api.circle.com treats eip155:5042 as unsupported.
    const arcPrivateMainnet = networkId === 'eip155:5042'
    f = new BatchFacilitatorClient({ url: CHAINS[networkId].facilitatorUrl, arcPrivateMainnet })
    facilitators.set(networkId, f)
  }
  return f
}

function buildPaymentRequirements(networkId: NetworkId, sellerPriceUsd: number) {
  const chain = CHAINS[networkId]
  const buyerAmount = marketplacePriceAmounts(sellerPriceUsd).buyerAtomic
  return {
    scheme: 'exact' as const,
    network: networkId,
    asset: chain.usdc,
    amount: buyerAmount.toString(),
    payTo: PLATFORM_ADDRESS,
    maxTimeoutSeconds: 604900,
    extra: {
      name: 'GatewayWalletBatched',
      version: '1',
      verifyingContract: chain.gatewayWallet,
    },
  }
}

// x402 v2 HTTP transport limit; some clients reject a longer header value.
const MAX_PAYMENT_REQUIRED_HEADER_BYTES = 8190
const encodeHeader = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')

export function build402Response(sellerPriceUsd: number, resourceUrl = '/api/proxy', bazaar?: BazaarExtension): NextResponse {
  const accepts = enabledNetworks().map(n => buildPaymentRequirements(n, sellerPriceUsd))
  const buyerPrice = (sellerPriceUsd * (1 + BUYER_PLATFORM_FEE_RATE)).toFixed(6)
  const paymentRequired = {
    x402Version: 2,
    resource: {
      url: resourceUrl,
      description: `API call — $${buyerPrice} USDC (incl. 10% platform fee)`,
      mimeType: 'application/json',
    },
    accepts,
    extensions: {
      hint: `Discover and pay for more APIs at ${marketplaceOrigin()}`,
    },
  }
  let header = encodeHeader(paymentRequired)
  if (bazaar) {
    const described = encodeHeader({ ...paymentRequired, extensions: { ...paymentRequired.extensions, bazaar } })
    if (described.length <= MAX_PAYMENT_REQUIRED_HEADER_BYTES) header = described
  }
  return new NextResponse(JSON.stringify({}), {
    status: 402,
    headers: {
      'Content-Type': 'application/json',
      'PAYMENT-REQUIRED': header,
    },
  })
}

export async function paymentInfrastructureStatus(): Promise<
  { ready: true } | { ready: false; error: 'payment_storage_unavailable'; status: 503 }
> {
  try {
    await settlementStorageReady()
    return { ready: true }
  } catch {
    return { ready: false, error: 'payment_storage_unavailable', status: 503 }
  }
}

export async function verifyAndSettlePayment(
  request: NextRequest,
  sellerPriceUsd: number,
  sellerAddress: `0x${string}`,
  apiId: string,
): Promise<SettlementResult> {
  const signature = request.headers.get('payment-signature')
  if (!signature) return { success: false, error: 'no_payment', status: 402 }
  let payment: ReturnType<typeof parsePayment>
  try { payment = parsePayment(signature) }
  catch { return { success: false, error: 'invalid_payment', status: 400 } }
  const sellerAtomic = marketplacePriceAmounts(sellerPriceUsd).sellerAtomic
  if (!Number.isSafeInteger(sellerAtomic) || sellerAtomic <= 0) return { success: false, error: 'invalid_amount', status: 400 }
  return settleDurably({
    payment, apiId, seller: sellerAddress, sellerAtomic: String(sellerAtomic),
    candidates: KNOWN_NETWORKS.map(n => buildPaymentRequirements(n, sellerPriceUsd)), enabledNetworks: enabledNetworks(),
    facilitator: network => facilitatorFor(network as NetworkId), store: settlementStore(),
  })
}

/** Standard x402 v2 settlement metadata consumed by Circle and third-party clients. */
export function paymentResponseHeader(result: SettlementResult): string {
  if (!result.success || !result.payer || !result.network) throw new Error('Settlement metadata unavailable')
  return encodePaymentResponseHeader({
    success: true,
    payer: result.payer,
    transaction: result.transaction ?? '',
    network: result.network as Network,
    amount: result.amount,
  })
}

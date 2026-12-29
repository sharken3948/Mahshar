import { ARC_MAINNET } from '@/lib/arc'

export type NetworkId = 'eip155:5042' | 'eip155:8453' | 'eip155:137'
type ChainConfig = {
  label: string
  usdc: `0x${string}`
  gatewayWallet: `0x${string}`
  gatewayMinter?: `0x${string}`
  gatewayDomain: number
  facilitatorUrl: string
  gatewayClientChain: 'arc' | 'base' | 'polygon'
}

export const CHAINS: Record<NetworkId, ChainConfig> = {
  'eip155:5042': {
    label: 'Arc Mainnet',
    usdc: ARC_MAINNET.usdcAddress,
    gatewayWallet: ARC_MAINNET.gatewayWallet,
    gatewayMinter: '0x2222222d7164433c4C09B0b0D809a9b52C04C205',
    gatewayDomain: ARC_MAINNET.gatewayDomain,
    facilitatorUrl: 'https://gateway-api.circle.com',
    gatewayClientChain: 'arc',
  },
  'eip155:8453': {
    label: 'Base',
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    gatewayWallet: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE',
    gatewayMinter: '0x2222222d7164433c4C09B0b0D809a9b52C04C205',
    gatewayDomain: 6,
    facilitatorUrl: 'https://gateway-api.circle.com',
    gatewayClientChain: 'base',
  },
  'eip155:137': {
    label: 'Polygon PoS',
    usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    gatewayWallet: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE',
    gatewayMinter: '0x2222222d7164433c4C09B0b0D809a9b52C04C205',
    gatewayDomain: 7,
    facilitatorUrl: 'https://gateway-api.circle.com',
    gatewayClientChain: 'polygon',
  },
}

// Every network a past payment may have used; Arc stays first.
export const KNOWN_NETWORKS: NetworkId[] = ['eip155:5042', 'eip155:8453', 'eip155:137']

/** Networks open for new payments. Arc is always on; unknown values are ignored. */
export function enabledNetworks(): NetworkId[] {
  const requested = (process.env.PAYMENT_NETWORKS ?? '').split(',').map(value => value.trim())
  return KNOWN_NETWORKS.filter(network => network === 'eip155:5042' || requested.includes(network))
}

/** The networks list agents see in discovery and AI matching. */
export function publicPaymentNetworks() {
  return enabledNetworks().map(network => {
    const chain = CHAINS[network]
    const chainId = Number(network.split(':')[1])
    return {
      network,
      label: chain.label,
      chainId,
      usdc_asset: chain.usdc,
      payment_domain: { name: 'GatewayWalletBatched', version: '1', chainId, verifyingContract: chain.gatewayWallet },
      gateway_api: chain.facilitatorUrl,
    }
  })
}

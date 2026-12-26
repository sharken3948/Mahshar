/** Rebuilds public/openapi.json from public discovery data. Plain GETs only: no payment, database or secrets. */
import { writeFileSync } from 'node:fs'
import { buildCircleOpenApi, CIRCLE_SHOWCASE_IDS, pickShowcaseListing } from '../src/lib/marketplace/circle-openapi'
import { createDiscoveryClient } from '../src/lib/mcp/discovery-client'

const discovery = createDiscoveryClient({ origin: 'https://mahshar.xyz' })
const listings = await Promise.all(CIRCLE_SHOWCASE_IDS.map(async id => {
  const listing = await discovery.find(id)
  if (!listing) throw new Error(`Listing is not in public discovery: ${id}`)
  return pickShowcaseListing(listing)
}))
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
const spec = json(buildCircleOpenApi(listings))
writeFileSync(new URL('../public/openapi.json', import.meta.url), spec)
writeFileSync(new URL('../tests/agent/circle-showcase.fixture.json', import.meta.url), json(listings))
console.log(`Wrote public/openapi.json with ${listings.length} listing(s)`)

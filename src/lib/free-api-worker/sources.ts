/** Source adapters only; qualification remains in the existing pipeline. */
import { catalog, SOURCES, text } from './discovery'
import { canonical, digest, lead, type Lead } from './model'
import { safeUrl, safeEndpoint, type Page } from './network'

export type Source = { id: string; name: string; url: string; kind: 'catalog' | 'guru' | 'mixed' | 'met' | 'markdown' | 'json-list' | 'ckan' | 'socrata' | 'apis-json' | 'official'; maxEntries?: number }
export const DISCOVERY_SOURCES: Source[] = [
  ...SOURCES.map((url, index) => ({ id: ['freepublicapis', 'public-apis', 'marcelscruz', 'public-api-lists'][index],
    name: ['FreePublicAPIs', 'public-apis/public-apis', 'marcelscruz/public-apis', 'public-api-lists/public-api-lists'][index], url, kind: 'catalog' as const })),
  { id: 'mixed-analytics', name: 'Mixed Analytics — Free Open APIs', url: 'https://mixedanalytics.com/blog/list-actually-free-open-no-auth-needed-apis/', kind: 'mixed' },
  { id: 'met-norway', name: 'MET Norway — official Weather API products', url: 'https://api.met.no/weatherapi/', kind: 'met' },
  { id: 'n0shake', name: 'n0shake/Public-APIs', url: 'https://raw.githubusercontent.com/n0shake/Public-APIs/master/README.md', kind: 'markdown' },
  { id: 'apis-guru', name: 'APIs.guru OpenAPI Directory', url: 'https://api.apis.guru/v2/providers.json', kind: 'guru' },
  // Machine-readable mirrors and indexes are intentionally separate sources so
  // their yields and failures remain visible in the admin progress record.
  { id: 'public-api-lists-json', name: 'Public API Lists JSON feed', url: 'https://public-api-lists.github.io/public-api-lists/api/all.json', kind: 'json-list' },
  { id: 'api-directory', name: 'API Directory curated public API index', url: 'https://apidirectory.dev/apis.json', kind: 'json-list', maxEntries: 100 },
  { id: 'api-atlas', name: 'API Atlas independent free API catalog', url: 'https://www.atlasapi.space/api/v1/catalog?type=api&limit=100', kind: 'json-list', maxEntries: 100 },
  { id: 'public-apis-live', name: 'Manavarya09 public-apis-live collection', url: 'https://raw.githubusercontent.com/Manavarya09/public-apis-live/main/data/apis.json', kind: 'json-list', maxEntries: 100 },
  { id: 'smew-public-apis', name: 'smew-tech/public-apis GitHub collection', url: 'https://raw.githubusercontent.com/smew-tech/public-apis/master/README.md', kind: 'markdown' },
  { id: 'nws', name: 'US National Weather Service official API', url: 'https://www.weather.gov/documentation/services-web-api', kind: 'official' },
  { id: 'census', name: 'US Census Bureau official API catalog', url: 'https://www.census.gov/data/developers/data-sets.html', kind: 'official' },
  { id: 'open-meteo', name: 'Open-Meteo official API documentation', url: 'https://open-meteo.com/en/docs', kind: 'official' },
]
export type DiscoveryProgress = {
  source: number; urls: string[]; seen: string[]; refreshAt: string | null
  stats: Record<string, { name: string; pages: number; observed: number; admitted: number; duplicates: number; errors: string[] }>
}
export const freshDiscovery = (): DiscoveryProgress => ({ source: 0, urls: [], seen: [], refreshAt: null, stats: {} })
const clean = (value: string) => text(value).replace(/\s+/g, ' ').trim()
function link(cell: string, base: string) {
  const found = [...cell.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].find(match => clean(match[2]))
  if (!found) return null
  try { const url = new URL(found[1].replace(/&amp;/g, '&'), base).href; return safeUrl(url) ? { url, name: clean(found[2]) } : null } catch { return null }
}
export function sourcePage(source: Source, page: Page): { leads: Lead[]; next: string[] } {
  const leads: Lead[] = [], next: string[] = []
  const add = (input: Parameters<typeof lead>[0], identity?: string, provider?: string) => {
    const item = lead(input)
    if (item) leads.push(identity ? { ...item, providerId: provider ?? item.providerId, id: digest(identity), serviceIdentity: identity } : item)
  }
  if (source.kind === 'catalog') return { leads: catalog(page.body, source.url), next }
  if (source.kind === 'json-list') {
    const parsed = JSON.parse(page.body)
    const entries = (Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : Array.isArray(parsed?.apis) ? parsed.apis : Array.isArray(parsed?.data) ? parsed.data : []).slice(0, source.maxEntries ?? Number.MAX_SAFE_INTEGER)
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const value = entry as Record<string, unknown>
      const docs = [value.documentation, value.docs, value.docsUrl, value.link, value.url].find((item): item is string => typeof item === 'string' && !!safeUrl(item))
      if (!docs) continue
      const endpoint = [value.endpoint, value.api, value.baseUrl].find((item): item is string => typeof item === 'string' && safeEndpoint(item))
      const name = typeof value.name === 'string' ? value.name : typeof value.title === 'string' ? value.title : ''
      if (!name) continue
      add({ name, description: clean(String(value.description ?? value.category ?? name)), docs,
        sources: [source.url], auth: /^(?:no|none|false|n\/a)$/i.test(String(value.auth ?? '')) ? 'none' : 'unknown',
        ...(endpoint ? { endpoints: [endpoint] } : {}) }, endpoint ? `json-list:${canonical(endpoint)}` : undefined)
    }
  } else if (source.kind === 'ckan') {
    const parsed = JSON.parse(page.body), datasets = Array.isArray(parsed?.result?.results) ? parsed.result.results : []
    for (const dataset of datasets) {
      if (!dataset || typeof dataset !== 'object') continue
      const row = dataset as Record<string, unknown>, resources = Array.isArray(row.resources) ? row.resources : []
      const title = typeof row.title === 'string' ? row.title : 'Government open-data API'
      const description = clean(String(row.notes ?? row.title ?? 'Government open data'))
      const landing = typeof row.url === 'string' && safeUrl(row.url) ? row.url : source.url
      for (const resource of resources.slice(0, 12)) {
        if (!resource || typeof resource !== 'object') continue
        const item = resource as Record<string, unknown>, target = typeof item.url === 'string' ? item.url : ''
        const format = String(item.format ?? item.mimetype ?? '').toLowerCase()
        // A bounded, explicit resource URL is an API/data candidate; binary
        // downloads, archives and documentation-only resources are left out.
        if (!safeEndpoint(target) || /(?:zip|tar|gzip|pdf|shp|kml|geotiff|image)/i.test(format)) continue
        if (!/(?:api|json|csv|xml|geojson|data|feed|service|endpoint)/i.test(`${title} ${description} ${String(item.name ?? '')} ${format}`)) continue
        const name = `${title}${typeof item.name === 'string' && item.name ? ' — ' + item.name : ''}`
        add({ name, description, docs: landing, sources: [source.url, landing], auth: 'none', endpoints: [target] }, `ckan:${canonical(target)}`)
      }
    }
  } else if (source.kind === 'socrata') {
    const parsed = JSON.parse(page.body), entries = Array.isArray(parsed?.results) ? parsed.results : []
    for (const entry of entries) {
      const resource = entry?.resource, metadata = entry?.metadata
      let domainName = typeof entry?.metadata?.domain === 'string' ? entry.metadata.domain : ''
      try { if (typeof entry?.permalink === 'string') domainName = new URL(entry.permalink).hostname } catch { /* malformed catalog row */ }
      const identifier = typeof resource?.id === 'string' ? resource.id : ''
      if (!domainName || !/^[a-z0-9.-]+$/i.test(domainName) || !/^[a-f0-9-]{8,}$/i.test(identifier)) continue
      const endpoint = `https://${domainName}/resource/${identifier}.json`
      if (!safeEndpoint(endpoint)) continue
      const name = typeof resource?.name === 'string' ? resource.name : 'Government open-data API'
      const docs = typeof entry?.permalink === 'string' && safeUrl(entry.permalink) ? entry.permalink : `https://${domainName}/`
      add({ name, description: clean(String(resource?.description ?? metadata?.description ?? name)), docs,
        sources: [source.url, docs], auth: 'none', endpoints: [endpoint] }, `socrata:${endpoint}`)
    }
  } else if (source.kind === 'apis-json') {
    const parsed = JSON.parse(page.body), entries = Array.isArray(parsed?.apis) ? parsed.apis : Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed) ? parsed : []
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const value = entry as Record<string, unknown>, properties = Array.isArray(value.properties) ? value.properties : []
      const urls = properties.flatMap((property: any) => typeof property?.url === 'string' ? [property.url] : [])
      const docs = urls.find(url => /documentation|developer|reference/i.test(String(url))) ?? urls.find(url => safeUrl(url))
      if (typeof value.name !== 'string' || !docs || !safeUrl(docs)) continue
      const official = typeof value.humanURL === 'string' && safeUrl(value.humanURL) ? value.humanURL : null
      add({ name: value.name, description: clean(String(value.description ?? value.name)), docs,
        sources: [source.url, ...(official ? [official] : [])], auth: 'unknown' }, `apis-json:${canonical(docs)}`)
    }
  } else if (source.kind === 'official') {
    const id = source.id
    const descriptions: Record<string, string> = {
      nws: 'Official National Weather Service public weather and alerts API',
      census: 'Official US Census public demographic and economic data APIs',
      'open-meteo': 'Official Open-Meteo free weather forecast API',
    }
    add({ name: source.name, description: descriptions[id] ?? source.name, docs: source.url, sources: [source.url], auth: 'none' }, `official:${id}`)
  } else if (source.kind === 'guru') {
    const parsed = JSON.parse(page.body)
    if (page.url.endsWith('/providers.json')) {
      if (!Array.isArray(parsed.data)) throw new Error('invalid_provider_directory')
      for (const provider of parsed.data) if (typeof provider === 'string' && /^[a-z0-9._:-]+$/i.test(provider)) {
        next.push(`https://api.apis.guru/v2/${encodeURIComponent(provider)}.json`)
      }
    } else {
      for (const [key, value] of Object.entries(parsed.apis ?? parsed) as Array<[string, any]>) {
        // The provider endpoint returns flattened preferred APIs under `apis`;
        // the full directory format also supports an explicit versions map.
        const version = value?.versions ? value.versions[value.preferred] : value
        if (!version || typeof version.swaggerUrl !== 'string' || typeof version.info?.title !== 'string') continue
        const info = version.info, provider = key.split(':')[0].toLowerCase()
        const official = (Array.isArray(info['x-origin']) ? info['x-origin'] : []).map((origin: any) => origin?.url)
          .filter((url: unknown): url is string => typeof url === 'string' && !!canonical(url))
        // The catalog's preferred spec identifies a service, not each version or operation.
        add({ name: info.title, description: clean(String(info.description ?? info.title)), docs: version.swaggerUrl,
          sources: [...new Set([source.url, page.url, ...official])], auth: 'unknown' }, `apis.guru:${key}`, provider)
      }
    }
  } else if (source.kind === 'mixed') {
    for (const row of page.body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(cell => cell[1])
      if (cells.length !== 5) continue
      const api = link(cells[2], page.url)
      if (!api || /API Directories/i.test(clean(cells[1]))) continue
      const sample = link(cells[4], page.url)
      const input = { name: api.name, description: clean(cells[3]), docs: api.url, sources: [source.url], auth: 'none' as const,
        ...(sample && safeEndpoint(sample.url) ? { endpoints: [sample.url] } : {}) }
      const item = lead(input)
      const identity = input.endpoints?.[0] ? lead({ ...input, docs: input.endpoints[0] }) : null
      if (item) leads.push(identity ? { ...item, id: identity.id, providerId: identity.providerId } : item)
    }
  } else if (source.kind === 'met') {
    for (const row of page.body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(cell => cell[1])
      const product = cells.map(cell => link(cell, page.url)).find(value => value && /\/weatherapi\/[^/]+\/\d/.test(value.url))
      if (!product) continue
      const name = product.name.replace(/\s+\d+(?:\.\d+)*\s*$/, '')
      add({ name: 'MET Norway ' + name, description: clean(cells.join(' ')), docs: product.url, sources: [source.url], auth: 'unknown' },
        `met.no:${new URL(product.url).pathname.split('/')[2].toLowerCase()}`, 'met.no')
    }
  } else {
    // This independent collection has its own three-column service table format.
    for (const line of page.body.split(/\r?\n/)) {
      if (!line.startsWith('|')) continue
      const cells = line.split('|').slice(1, -1).map(cell => cell.trim())
      const match = cells[0]?.match(/^\[(?:\*\*)?([^\]]+?)(?:\*\*)?\]\((https:\/\/[^\s)]+)\)$/)
      if (!match || cells.length !== 3) continue
      const description = clean(cells[1])
      if (/\bsdk\b/i.test(description) && !/\bapis?\b/i.test(description)) continue
      add({ name: match[1].replace(/\*\*/g, ''), description, docs: match[2], sources: [source.url], auth: 'unknown' })
    }
  }
  return { leads, next: [...new Set(next)] }
}

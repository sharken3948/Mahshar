// Local example-agent state only. Capabilities are bearer secrets: never log records.
// Like Canary, checkpoint before submission and use private, fsynced atomic writes.
// Unlike encrypted Canary evidence, this private file contains NO reusable payment proof.
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, join, resolve, parse, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

export type PurchaseIdentity = { journalId: string } | { attemptId: string } | { purchaseId: string }
export type PurchaseRecord = {
  version: 1
  journalId: string
  origin: string
  wallet: string
  apiId: string
  createdAt: string
  authorizationIdentity: string // Hash of the exact signed envelope; NOT the server payment fingerprint.
  requestFingerprint: string
  payment: { network: string; amountAtomic: string; nonce: string; validAfter: string; validBefore: string;
    asset: string; payTo: string; domain: { name: string; version: string; verifyingContract: string } }
  state: 'submitting' | 'recorded' | 'uncertain'
  attemptId?: string
  purchaseId?: string
  purchaseAccessToken?: string
  settlementReference?: string
  httpStatus?: number
  deliveryState?: string
  responseFingerprint?: string
}

export interface PurchaseJournal {
  save(record: PurchaseRecord): Promise<void>
  get(origin: string, wallet: string, apiId: string, identity: PurchaseIdentity): Promise<PurchaseRecord | null>
}

type Journal = { version: 1; purchases: PurchaseRecord[] }
const unavailable = () => new Error('purchase_journal_unavailable')
const id = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
function objectWithKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
function validPayment(value: unknown) {
  if (!objectWithKeys(value, ['network', 'amountAtomic', 'nonce', 'validAfter', 'validBefore', 'asset', 'payTo', 'domain'])) return false
  const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0
  const integer = (v: unknown) => typeof v === 'string' && /^\d{1,78}$/.test(v)
  const address = (v: unknown) => typeof v === 'string' && /^0x[\da-f]{40}$/i.test(v)
  const domain = value.domain
  // Validate stored evidence, not its current eligibility: historical authorizations may be expired.
  return text(value.network) && integer(value.amountAtomic)
    && typeof value.nonce === 'string' && /^0x[\da-f]{64}$/i.test(value.nonce)
    && integer(value.validAfter) && integer(value.validBefore)
    && address(value.asset) && address(value.payTo)
    && objectWithKeys(domain, ['name', 'version', 'verifyingContract'])
    && text(domain.name) && text(domain.version) && address(domain.verifyingContract)
}
function validRecord(r: PurchaseRecord) {
  return r?.version === 1 && id(r.journalId) && id(r.apiId)
    && typeof r.origin === 'string' && /^0x[\da-f]{40}$/.test(r.wallet)
    && /^[\da-f]{64}$/.test(r.authorizationIdentity) && /^[\da-f]{64}$/.test(r.requestFingerprint)
    && validPayment(r.payment) && ['submitting', 'recorded', 'uncertain'].includes(r.state)
}
function validateRecords(records: PurchaseRecord[]) {
  const journalIds = new Set<string>(), identities = new Set<string>()
  for (const record of records) {
    if (!validRecord(record) || journalIds.has(record.journalId)) throw unavailable()
    journalIds.add(record.journalId)
    // Server identities are unique within an origin, even across wallets/APIs.
    for (const key of ['authorizationIdentity', 'attemptId', 'purchaseId'] as const) {
      const value = record[key]
      if (value === undefined) continue
      if (!id(value)) throw unavailable()
      const identity = JSON.stringify([record.origin, key, value])
      if (identities.has(identity)) throw unavailable()
      identities.add(identity)
    }
  }
}
function select(records: PurchaseRecord[], origin: string, wallet: string, apiId: string, identity: PurchaseIdentity) {
  if (!identity || Object.keys(identity).length !== 1) throw new Error('exact_purchase_identity_required')
  const [key, value] = Object.entries(identity)[0]
  if (!['journalId', 'attemptId', 'purchaseId'].includes(key) || !id(value)) throw new Error('exact_purchase_identity_required')
  const rows = records.filter(r => r.origin === origin && r.wallet === wallet.toLowerCase() && r.apiId === apiId
    && r[key as keyof PurchaseRecord] === value)
  if (rows.length > 1) throw unavailable()
  return rows[0] ? structuredClone(rows[0]) : null
}
function save(records: PurchaseRecord[], record: PurchaseRecord) {
  validateRecords(records)
  validateRecords([record])
  const existing = records.find(r => r.journalId === record.journalId)
  const frozen = (r: PurchaseRecord) => JSON.stringify([r.version, r.journalId, r.origin, r.wallet, r.apiId,
    r.createdAt, r.authorizationIdentity, r.requestFingerprint, r.payment])
  if (existing && (frozen(existing) !== frozen(record)
    || ['attemptId', 'purchaseId', 'purchaseAccessToken'].some(key => {
      const k = key as keyof PurchaseRecord
      return existing[k] !== undefined && existing[k] !== record[k]
    }))) throw unavailable()
  if (records.some(r => r.journalId !== record.journalId && r.origin === record.origin && (
    r.authorizationIdentity === record.authorizationIdentity
    || record.attemptId && r.attemptId === record.attemptId
    || record.purchaseId && r.purchaseId === record.purchaseId))) throw unavailable()
  const next = records.filter(r => r.journalId !== record.journalId)
  next.push(structuredClone(record))
  return next
}

export class MemoryPurchaseJournal implements PurchaseJournal {
  private records: PurchaseRecord[] = []
  async save(record: PurchaseRecord) { this.records = save(this.records, record) }
  async get(origin: string, wallet: string, apiId: string, identity: PurchaseIdentity) {
    return select(this.records, origin, wallet, apiId, identity)
  }
}

async function noSymlinks(path: string) {
  let current = parse(path).root
  for (const part of relative(current, path).split(sep).filter(Boolean)) {
    current = join(current, part)
    try { if ((await lstat(current)).isSymbolicLink()) throw unavailable() }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}
async function syncDirectory(path: string) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
// Serialize writes from separate instances in this process; another process fails closed on the lock.
const queues = new Map<string, Promise<void>>()
export class JsonPurchaseJournal implements PurchaseJournal {
  readonly path: string
  constructor(path: string) { this.path = resolve(path) }
  private async directory() {
    const directory = dirname(this.path)
    await noSymlinks(directory)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const info = await lstat(directory)
    if (!info.isDirectory() || (info.mode & 0o777) !== 0o700) throw unavailable()
    await syncDirectory(dirname(directory))
    return directory
  }
  private async read(): Promise<Journal> {
    await noSymlinks(this.path)
    let handle
    try { handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, purchases: [] }
      throw error
    }
    try {
      const info = await handle.stat()
      if (!info.isFile() || (info.mode & 0o777) !== 0o600) throw unavailable()
      const value = JSON.parse(await handle.readFile('utf8')) as Journal
      // Never overwrite corrupt files or silently discard the old wallet/API map.
      if (value.version !== 1 || !Array.isArray(value.purchases)) throw unavailable()
      validateRecords(value.purchases)
      return value
    } finally { await handle.close() }
  }
  async get(origin: string, wallet: string, apiId: string, identity: PurchaseIdentity) {
    try {
      await this.directory()
      return select((await this.read()).purchases, origin, wallet, apiId, identity)
    } catch { throw unavailable() }
  }
  save(record: PurchaseRecord) {
    const previous = queues.get(this.path) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => this.write(record))
    queues.set(this.path, next)
    const clear = () => { if (queues.get(this.path) === next) queues.delete(this.path) }
    void next.then(clear, clear)
    return next
  }
  private async write(record: PurchaseRecord) {
    let lock, temporary: string | undefined
    try {
      const directory = await this.directory()
      lock = await open(`${this.path}.lock`, 'wx', 0o600)
      const current = await this.read()
      const purchases = save(current.purchases, record)
      temporary = `${this.path}.${randomUUID()}.tmp`
      const handle = await open(temporary, 'wx', 0o600)
      try {
        if (((await handle.stat()).mode & 0o777) !== 0o600) throw unavailable()
        await handle.writeFile(JSON.stringify({ version: 1, purchases }) + '\n')
        await handle.sync()
      } finally { await handle.close() }
      await rename(temporary, this.path)
      temporary = undefined
      await syncDirectory(directory)
    } catch { throw unavailable() }
    finally {
      if (temporary) await unlink(temporary).catch(() => undefined)
      if (lock) {
        await lock.close()
        await unlink(`${this.path}.lock`)
      }
    }
  }
}

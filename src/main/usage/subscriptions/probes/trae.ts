/**
 * Trae quota probes (CN + international).
 *
 * The IDE keeps its login in `<appData>/<product>/User/globalStorage/storage.json`
 * under `iCubeAuthInfo://icube.cloudide` as a base64 "tc" blob:
 * `[6B header][32B random][SHA-512 checksum + AES-128-CBC ciphertext]`, keyed by
 * `SHA-512(SHA-512(random) + SALT_A⊕SALT_B)` with salts hard-coded in Trae's
 * frontend (public reverse engineering). The decrypted payload is
 * `{token, refreshToken, expiredAt, userId, account}`.
 *
 * The token lives ~14 days and the IDE refreshes it on launch; an expired token
 * maps to the honest "reopen Trae" state — this probe never refreshes (that call
 * needs an ECDSA device proof). The JWT never leaves the main process.
 */

import { createDecipheriv, createHash } from 'node:crypto'
import { join } from 'node:path'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import {
  PROBE_TIMEOUT_MS,
  isTimeoutError,
  num,
  objOf,
  readJsonFile,
  readTextFile,
  type ProbeDeps
} from './shared'

const CN_USAGE_URL = 'https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage'
const INTL_SG_URL = 'https://api-sg-central.trae.ai/trae/api/v1/pay/user_current_entitlement_list'
const INTL_US_URL = 'https://api-us-east.trae.ai/trae/api/v1/pay/user_current_entitlement_list'
const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'

/** Candidate app-data dirs, newest layout first. */
const CN_APP_DIRS = ['TRAE SOLO CN', 'Trae CN'] as const
const INTL_APP_DIRS = ['TRAE SOLO', 'Trae'] as const

const SALT_A = Uint8Array.from([
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155,
  47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76,
  149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37
])
const SALT_B = Uint8Array.from([
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181,
  74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235,
  187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125
])
const SALT_C = Uint8Array.from([
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176, 135, 99, 96, 18, 127,
  101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156, 51, 229, 121, 35, 17, 153, 141, 177, 110,
  131, 150, 128, 172, 255, 254, 6, 18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209
])
const SALT_D = Uint8Array.from([
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145, 50, 196, 165, 42,
  254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106, 175, 148, 31, 204, 186, 186, 165, 182, 87,
  142, 49, 10, 39, 110, 26, 154, 86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170
])

function xorSalts(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length)
  for (let i = 0; i < a.length; i++) out[i] = (a[i] as number) ^ (b[i] as number)
  return out
}

export interface TraeAuth {
  token: string
  userId: string
  expiredAt: string | null
}

/**
 * Decrypt one "tc" storage value. Returns null for anything this shim does not
 * recognise (plaintext values, foreign headers, torn data) — never throws.
 */
export function decryptTcValue(value: unknown): TraeAuth | null {
  if (typeof value !== 'string' || value === '') return null
  // International builds may keep the same key as plaintext JSON.
  if (value.trimStart().startsWith('{')) {
    try {
      const plain = objOf(JSON.parse(value))
      const token = typeof plain?.token === 'string' ? plain.token : ''
      if (token === '') return null
      return {
        token,
        userId: typeof plain?.userId === 'string' ? plain.userId : '',
        expiredAt: typeof plain?.expiredAt === 'string' ? plain.expiredAt : null
      }
    } catch {
      return null
    }
  }
  try {
    const buf = Buffer.from(value, 'base64')
    if (buf.length < 38 + 64 + 2) return null
    const isAes = buf[0] === 0x74 && buf[1] === 0x63 && buf[2] === 5 && buf[3] === 0x10
    const isPrivate = buf[0] === 18 && buf[1] === 57 && buf[2] === 32 && buf[3] === 32
    if (!isAes && !isPrivate) return null
    const salt = xorSalts(isPrivate ? SALT_C : SALT_A, isPrivate ? SALT_D : SALT_B)
    const hashOfRandom = createHash('sha512').update(buf.subarray(6, 38)).digest()
    const finalHash = createHash('sha512').update(Buffer.concat([hashOfRandom, salt])).digest()
    const decipher = createDecipheriv('aes-128-cbc', finalHash.subarray(0, 16), finalHash.subarray(16, 32))
    const plain = Buffer.concat([decipher.update(buf.subarray(38)), decipher.final()])
    // [64B SHA-512 of the body][body JSON] — the checksum doubles as a sanity check.
    const stored = plain.subarray(0, 64)
    const body = plain.subarray(64)
    if (!stored.equals(createHash('sha512').update(body).digest())) return null
    const parsed = objOf(JSON.parse(body.toString('utf8')))
    const token = typeof parsed?.token === 'string' ? parsed.token : ''
    if (token === '') return null
    return {
      token,
      userId: typeof parsed?.userId === 'string' ? parsed.userId : '',
      expiredAt: typeof parsed?.expiredAt === 'string' ? parsed.expiredAt : null
    }
  } catch {
    return null
  }
}

interface StorageHit {
  storageFile: string
  storage: Record<string, unknown>
}

async function findStorage(deps: ProbeDeps, dirs: readonly string[]): Promise<StorageHit | null> {
  const appData = deps.appDataDir ?? ''
  for (const dir of dirs) {
    const file = join(appData, dir, 'User', 'globalStorage', 'storage.json')
    const parsed = await readJsonFile(file)
    if (!parsed.ok) continue
    const record = objOf(parsed.json)
    if (record) return { storageFile: file, storage: record }
  }
  return null
}

function baseHeaders(auth: TraeAuth, machineId: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Cloud-IDE-JWT ${auth.token}`,
    'X-Cloudide-Token': auth.token,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-app-id': APP_ID,
    'x-device-type': 'windows'
  }
  if (auth.userId !== '') headers['x-uid'] = auth.userId
  if (machineId != null) headers['x-machine-id'] = machineId
  return headers
}

async function readMachineId(storageFile: string): Promise<string | null> {
  const text = await readTextFile(join(storageFile, '..', '..', '..', 'machineid'))
  return text?.trim() || null
}

async function openSession(deps: ProbeDeps, dirs: readonly string[]): Promise<{ auth: TraeAuth; headers: Record<string, string>; storage: Record<string, unknown> } | null> {
  const hit = await findStorage(deps, dirs)
  if (!hit) return null
  const auth = decryptTcValue(hit.storage['iCubeAuthInfo://icube.cloudide'])
  if (!auth) return null
  if (auth.expiredAt && Date.parse(auth.expiredAt) <= (deps.now ?? Date.now)()) return null
  const machineId = await readMachineId(hit.storageFile)
  return { auth, headers: baseHeaders(auth, machineId), storage: hit.storage }
}

function resetAnchor(packs: Array<{ resetsAt: number | null }>, now: number): number | null {
  const upcoming = packs
    .map((p) => p.resetsAt)
    .filter((v): v is number => v != null && v > now)
    .sort((a, b) => a - b)
  return upcoming[0] ?? null
}

export async function probeTrae(deps: ProbeDeps): Promise<QuotaOutcome> {
  const hit = await findStorage(deps, CN_APP_DIRS)
  if (!hit) return { available: false, reason: 'no-auth-file' }
  const auth = decryptTcValue(hit.storage['iCubeAuthInfo://icube.cloudide'])
  if (!auth) return { available: false, reason: 'no-auth-token' }
  if (auth.expiredAt && Date.parse(auth.expiredAt) <= (deps.now ?? Date.now)()) {
    return { available: false, reason: 'token-expired' }
  }
  const headers = baseHeaders(auth, await readMachineId(hit.storageFile))
  try {
    const res = await deps.fetchImpl(CN_USAGE_URL, {
      method: 'POST',
      headers,
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    const json = objOf(await res.json().catch(() => null))
    if (!json) return { available: false, reason: 'malformed-body' }
    const summary = objOf(json.usage_summary) ?? {}
    const consumed = num(summary.consumed_amount)
    const total = num(summary.total_amount)
    if (consumed == null || total == null || total <= 0) return { available: false, reason: 'malformed-body' }
    const ratio = num(summary.consumption_ratio)
    const percent = ratio != null ? ratio * 100 : (consumed / total) * 100

    const packs: Array<{ name: string; credits: number | null; resetsAt: number | null }> = []
    for (const item of Array.isArray(json.user_entitlement_pack_list) ? json.user_entitlement_pack_list : []) {
      const pack = objOf(item)
      if (!pack) continue
      if (pack.status !== 1 || pack.is_hide === true) continue
      const name = typeof pack.display_desc === 'string' ? pack.display_desc : ''
      if (name === '') continue
      const expireSec = num(pack.expire_time)
      packs.push({
        name,
        credits: num(objOf(objOf(pack.entitlement_base_info)?.quota)?.credits_limit),
        resetsAt: expireSec != null ? expireSec * 1000 : null
      })
    }
    const body = {
      percent: Math.min(100, Math.max(0, percent)),
      consumed,
      total,
      unit: 'credits',
      resetsAt: resetAnchor(packs, (deps.now ?? Date.now)()),
      plan: json.is_credits_billing === true ? 'Trae CN' : null,
      packs
    }
    return { available: true, body: JSON.stringify(body) }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

/**
 * The account's deployment region, read from the storage's own hints. Only an
 * explicit US value routes to the us-east host; anything else stays on SG.
 */
export function intlRegionOf(storage: Record<string, unknown>): 'sg' | 'us' {
  const hints: unknown[] = []
  const userRegion = objOf(storage.userRegion)
  if (userRegion) hints.push(userRegion._aiRegion)
  hints.push(storage.uidRegion, storage.aiRegion, storage.region)
  for (const hint of hints) {
    if (typeof hint === 'string' && /^US(?:[-_ ]|$)/i.test(hint.trim())) return 'us'
  }
  return 'sg'
}

function packNumber(value: unknown): number | null {
  const n = num(value)
  return n != null && n >= 0 ? n : null
}

function expiryToMs(value: unknown): number | null {
  const numeric = packNumber(value)
  if (numeric != null) return numeric < 1e12 ? numeric * 1000 : numeric
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * The international build's entitlement usage, normalized into the same body
 * contract as the CN probe (`{percent, consumed, total, resetsAt, plan, packs}`
 * with USD figures) so one view-model serves both cards.
 */
export async function probeTraeIntl(deps: ProbeDeps): Promise<QuotaOutcome> {
  const session = await openSession(deps, INTL_APP_DIRS)
  if (!session) {
    // Distinguish "no Trae Intl install" from an expired token, so the card can
    // say "reopen Trae" when that is the truth.
    const hit = await findStorage(deps, INTL_APP_DIRS)
    if (!hit) return { available: false, reason: 'no-auth-file' }
    const auth = decryptTcValue(hit.storage['iCubeAuthInfo://icube.cloudide'])
    return { available: false, reason: auth ? 'token-expired' : 'no-auth-token' }
  }
  const url = intlRegionOf(session.storage) === 'us' ? INTL_US_URL : INTL_SG_URL
  try {
    const res = await deps.fetchImpl(url, {
      method: 'POST',
      headers: session.headers,
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    const json = objOf(await res.json().catch(() => null))
    if (!json) return { available: false, reason: 'malformed-body' }
    const code = json.code ?? json.Code
    if (code != null) {
      const numeric = Number(code)
      // 1001 / 20101 / 401 are the auth-expired trio; other non-zero codes are a
      // shape this build does not know and must not parse positionally.
      if (numeric === 1001 || numeric === 20101 || numeric === 401) {
        return { available: false, reason: 'token-expired' }
      }
      if (String(code) !== '0') return { available: false, reason: 'malformed-body' }
    }
    const payload = objOf(json.data ?? json.Result ?? json.result ?? json)
    const packList = payload?.user_entitlement_pack_list
    if (!Array.isArray(packList)) return { available: false, reason: 'malformed-body' }

    let consumed = 0
    let total = 0
    let found = false
    const packs: Array<{ name: string; credits: number | null; resetsAt: number | null }> = []
    for (const item of packList) {
      const pack = objOf(item)
      if (!pack) continue
      const base = objOf(pack.entitlement_base_info)
      const quota = base ? objOf(base.quota) : null
      if (!quota || !base) continue
      const allowance = packNumber(quota.basic_usage_limit)
      if (allowance == null) continue
      found = true
      const bonus = packNumber(quota.bonus_usage_limit) ?? 0
      total += allowance + bonus
      const usage = objOf(pack.usage)
      consumed += (usage ? packNumber(usage.basic_usage_amount) : null) ?? 0
      consumed += (usage ? packNumber(usage.bonus_usage_amount) : null) ?? 0
      const expiry = expiryToMs(base.end_time ?? base.expire_time ?? pack.end_time)
      const name = typeof pack.display_desc === 'string' ? pack.display_desc : ''
      packs.push({ name, credits: allowance + bonus > 0 ? allowance + bonus : null, resetsAt: expiry })
    }
    if (!found || total <= 0) return { available: false, reason: 'malformed-body' }
    const body = {
      percent: Math.min(100, Math.max(0, (consumed / total) * 100)),
      consumed,
      total,
      unit: 'USD',
      resetsAt: resetAnchor(packs, (deps.now ?? Date.now)()),
      plan: null,
      packs: packs.filter((p) => p.name !== '')
    }
    return { available: true, body: JSON.stringify(body) }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

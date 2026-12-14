/**
 * Antigravity quota probe, one entry point per client flavour (IDE / App / CLI).
 *
 * All three clients draw on ONE allowance, so they answer with the same figures
 * — what differs is only where the login lives and whether the client is still
 * installed. The readable store on every platform is the IDE's
 * `state.vscdb` (SQLite, `ItemTable`), whose token blob is
 * base64 → protobuf → base64 → protobuf; the App and CLI keep theirs in the OS
 * keyring, which needs a native module this build does not ship. Those two
 * therefore read the IDE's store as a documented fallback: the allowance is the
 * same account on a normal install, and a missing store still reports the
 * honest `no-auth-file` instead of inventing anything.
 *
 * Cloud Code answers in one of two ways, and both are used:
 *  - `retrieveUserQuotaSummary` — the panel's source, groups with weekly and
 *    5-hour buckets;
 *  - `fetchAvailableModels` — the same allowance per model; used when the
 *    summary comes back with no group at all.
 *
 * Only the quota JSON leaves this module. The access token is never returned,
 * logged or persisted, and the CLI's files are never written.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import { ANTIGRAVITY_FLAVOURS, isAntigravityFlavour } from '../../../../shared/usage/subscriptionCards'
import { PROBE_TIMEOUT_MS, isTimeoutError, objOf, str, type ProbeDeps } from './shared'

const API_HOSTS = ['https://daily-cloudcode-pa.googleapis.com', 'https://cloudcode-pa.googleapis.com']
const QUOTA_PATH = '/v1internal:retrieveUserQuotaSummary'
const MODELS_PATH = '/v1internal:fetchAvailableModels'
const LOAD_ASSIST_PATH = '/v1internal:loadCodeAssist'
const REQUEST_TIMEOUT_MS = 6_000

const IDE_PRODUCT = ANTIGRAVITY_FLAVOURS.ide.dir

interface StoredCredentials {
  accessToken: string
  refreshToken: string
  /** Epoch ms, 0 when the store carried no expiry */
  expiresAt: number
}

// --- bounded protobuf reader (the token blob is nested base64/protobuf) ---

interface WireField {
  field: number
  value: number
  bytes?: Buffer
}

export function readWireFields(buf: Buffer): WireField[] {
  const out: WireField[] = []
  let i = 0
  while (i < buf.length) {
    let shift = 0
    let tag = 0
    while (i < buf.length) {
      const byte = buf[i++] as number
      tag |= (byte & 0x7f) * 2 ** shift
      shift += 7
      if ((byte & 0x80) === 0) break
    }
    if (shift > 35 || tag === 0) break
    const wire = tag & 7
    if (wire === 0) {
      let value = 0
      shift = 0
      while (i < buf.length) {
        const byte = buf[i++] as number
        value += (byte & 0x7f) * 2 ** shift
        shift += 7
        if ((byte & 0x80) === 0) break
      }
      out.push({ field: Math.floor(tag / 8), value })
    } else if (wire === 2) {
      let len = 0
      shift = 0
      while (i < buf.length) {
        const byte = buf[i++] as number
        len += (byte & 0x7f) * 2 ** shift
        shift += 7
        if ((byte & 0x80) === 0) break
      }
      if (len < 0 || i + len > buf.length) break
      out.push({ field: Math.floor(tag / 8), value: len, bytes: buf.subarray(i, i + len) })
      i += len
    } else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else break
  }
  return out
}

function pickMessage(fields: WireField[], n: number): Buffer | null {
  return fields.find((f) => f.field === n && f.bytes)?.bytes ?? null
}

function pickString(fields: WireField[], n: number): string {
  return pickMessage(fields, n)?.toString('utf8').trim() ?? ''
}

/**
 * Walk the nested envelope down to the token trio.
 *
 * ```
 * state.vscdb value
 *   base64 → { #1 authState…, #1 oauthTokenInfo… }
 *                            └─ { #1 sentinel, #2 payload }
 *                                                 └─ { #1 base64 }
 *                                                      └─ { #1 access, #2 "Bearer",
 *                                                           #3 refresh, #4 { #1 expiry } }
 * ```
 */
export function decodeAntigravityTokenBlob(base64: string): StoredCredentials | null {
  const outer = readWireFields(Buffer.from(base64, 'base64'))
  const tokenInfo = outer.filter((f) => f.field === 1 && f.bytes)[1]?.bytes ?? null
  if (!tokenInfo) return null
  const infoFields = readWireFields(tokenInfo)
  const payload = infoFields.find((f) => f.field === 2 && f.bytes)?.bytes ?? null
  if (!payload) return null
  const wrapped = readWireFields(payload).find((f) => f.bytes)?.bytes ?? null
  if (!wrapped) return null
  const tokens = readWireFields(Buffer.from(wrapped.toString('utf8'), 'base64'))
  const access = pickString(tokens, 1)
  const refresh = pickString(tokens, 3)
  if (access === '') return null
  const expiryField = pickMessage(tokens, 4)
  let expiresAt = 0
  if (expiryField) {
    const seconds = readWireFields(expiryField).find((f) => f.field === 1)
    if (seconds) expiresAt = seconds.value * 1000
  }
  return { accessToken: access, refreshToken: refresh, expiresAt }
}

/** Candidate `state.vscdb` paths for one flavour, most specific first. */
export function antigravityStorePaths(deps: ProbeDeps, flavour: keyof typeof ANTIGRAVITY_FLAVOURS): string[] {
  const appData = deps.appDataDir ?? ''
  const own = join(appData, ANTIGRAVITY_FLAVOURS[flavour].dir, 'User', 'globalStorage', 'state.vscdb')
  if (flavour === 'ide') return [own]
  // App / CLI keep their login in the OS keyring, which this build cannot read;
  // the IDE's store is the same account on a normal install.
  return [own, join(appData, IDE_PRODUCT, 'User', 'globalStorage', 'state.vscdb')]
}

async function openStore(path: string): Promise<{ value: unknown } | null> {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const row = db
        .prepare('SELECT value FROM ItemTable WHERE key = ?')
        .get('antigravityUnifiedStateSync.oauthToken') as { value?: unknown } | undefined
      return row ? { value: row.value } : null
    } finally {
      db.close()
    }
  } catch {
    // Store missing, locked by the IDE, or no node:sqlite in this runtime.
    return null
  }
}

async function readStoredCredentials(deps: ProbeDeps, flavour: keyof typeof ANTIGRAVITY_FLAVOURS): Promise<StoredCredentials | null> {
  for (const path of antigravityStorePaths(deps, flavour)) {
    const row = await openStore(path)
    if (!row || row.value == null) continue
    const text = Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value)
    const parsed = decodeAntigravityTokenBlob(text)
    if (parsed) return parsed
  }
  return null
}

/**
 * Whether this flavour is installed. Only an existing app-data directory is
 * provable, so `true` is reported there and `null` (present or unknown)
 * otherwise — never a `false` this probe cannot establish.
 */
function installedOf(deps: ProbeDeps, flavour: keyof typeof ANTIGRAVITY_FLAVOURS): boolean | null {
  try {
    return existsSync(join(deps.appDataDir ?? '', ANTIGRAVITY_FLAVOURS[flavour].dir)) ? true : null
  } catch {
    return null
  }
}

async function userAgent(deps: ProbeDeps): Promise<string> {
  const platform = deps.platform ?? process.platform
  const arch = process.arch
  return `antigravity/hub/2.0.0 ${platform === 'win32' ? 'windows' : platform}/${arch}`
}

function hasQuotaGroups(body: string): boolean {
  try {
    const parsed = objOf(JSON.parse(body))
    if (!parsed || !Array.isArray(parsed.groups)) return false
    return parsed.groups.some((group) => {
      const buckets = objOf(group)?.buckets
      return Array.isArray(buckets) && buckets.length > 0
    })
  } catch {
    return false
  }
}

function extractProjectId(value: unknown): string | null {
  const direct = str(value)
  if (direct != null) return direct
  const obj = objOf(value)
  if (!obj) return null
  return str(obj.id) ?? str(obj.projectId)
}

async function postJson(
  deps: ProbeDeps,
  url: string,
  accessToken: string,
  payload: unknown,
  ua: string
): Promise<Response | null> {
  try {
    return await deps.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': ua
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, PROBE_TIMEOUT_MS))
    })
  } catch {
    return null
  }
}

async function loadProject(deps: ProbeDeps, accessToken: string, ua: string): Promise<string | null> {
  for (const host of API_HOSTS) {
    const res = await postJson(deps, `${host}${LOAD_ASSIST_PATH}`, accessToken, { metadata: { ideType: 'ANTIGRAVITY' } }, ua)
    if (!res || !res.ok) continue
    const reply = objOf(await res.json().catch(() => null))
    const project = extractProjectId(reply?.cloudaicompanionProject)
    if (project != null) return project
  }
  return null
}

/** The summary body cut down to the fields the summarizer reads. */
function narrowSummary(body: string): string | null {
  try {
    const parsed = objOf(JSON.parse(body))
    if (!parsed || !Array.isArray(parsed.groups)) return null
    const groups: unknown[] = []
    for (const item of parsed.groups) {
      const group = objOf(item)
      if (!group) continue
      const buckets: unknown[] = []
      for (const rawBucket of Array.isArray(group.buckets) ? group.buckets : []) {
        const bucket = objOf(rawBucket)
        if (!bucket) continue
        const kept: Record<string, unknown> = {}
        for (const key of ['bucketId', 'window', 'resetTime', 'description']) {
          if (typeof bucket[key] === 'string') kept[key] = bucket[key]
        }
        if (typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)) {
          kept.remainingFraction = bucket.remainingFraction
        }
        if (bucket.disabled === true) kept.disabled = true
        buckets.push(kept)
      }
      groups.push({
        displayName: typeof group.displayName === 'string' ? group.displayName : '',
        buckets
      })
    }
    return JSON.stringify({ groups })
  } catch {
    return null
  }
}

/** Rebuild the pools from per-model quotas when the summary carries none. */
function groupsFromModels(models: Record<string, { disabled?: boolean; quotaInfo?: { remainingFraction?: unknown; resetTime?: unknown } }>): unknown | null {
  const families = new Map<string, { remaining: number; resetsAt: string }>()
  for (const [id, model] of Object.entries(models)) {
    if (model.disabled === true || !model.quotaInfo) continue
    const family = id.startsWith('claude') || id.startsWith('gpt') ? 'thirdParty' : id.includes('gemini') ? 'gemini' : null
    if (!family) continue
    const fraction = model.quotaInfo.remainingFraction
    const remaining = typeof fraction === 'number' && Number.isFinite(fraction) ? fraction : 0
    const resetsAt = typeof model.quotaInfo.resetTime === 'string' ? model.quotaInfo.resetTime : ''
    const current = families.get(family)
    if (!current) {
      families.set(family, { remaining, resetsAt })
      continue
    }
    current.remaining = Math.min(current.remaining, remaining)
    if (resetsAt !== '' && (current.resetsAt === '' || resetsAt < current.resetsAt)) current.resetsAt = resetsAt
  }
  if (families.size === 0) return null
  return {
    groups: [...families.entries()].map(([family, quota]) => ({
      displayName: family === 'gemini' ? 'Gemini Models' : 'Claude and GPT models',
      buckets: [
        {
          bucketId: family === 'gemini' ? 'gemini-5h' : '3p-5h',
          displayName: 'Five Hour Limit Remaining',
          window: '5h',
          ...(quota.resetsAt !== '' ? { resetTime: quota.resetsAt } : {}),
          remainingFraction: quota.remaining
        }
      ]
    }))
  }
}

async function fetchModels(deps: ProbeDeps, accessToken: string, project: string | null, ua: string): Promise<unknown | null> {
  for (const host of API_HOSTS) {
    const res = await postJson(deps, `${host}${MODELS_PATH}`, accessToken, { project }, ua)
    if (!res || !res.ok) continue
    const reply = objOf(await res.json().catch(() => null))
    const models = objOf(reply?.models)
    if (!models) continue
    const shape: Record<string, { disabled?: boolean; quotaInfo?: { remainingFraction?: unknown; resetTime?: unknown } }> = {}
    for (const [id, model] of Object.entries(models)) {
      const record = objOf(model)
      if (!record) continue
      shape[id] = {
        ...(record.disabled === true ? { disabled: true } : {}),
        ...(objOf(record.quotaInfo) ? { quotaInfo: objOf(record.quotaInfo) as { remainingFraction?: unknown; resetTime?: unknown } } : {})
      }
    }
    const built = groupsFromModels(shape)
    if (built) return built
  }
  return null
}

async function fetchSummary(
  deps: ProbeDeps,
  accessToken: string,
  project: string | null,
  ua: string
): Promise<{ body: string | null; status: number }> {
  let empty: { body: string | null; status: number } | null = null
  let last = { body: null as string | null, status: 0 }
  for (const host of API_HOSTS) {
    const res = await postJson(deps, `${host}${QUOTA_PATH}`, accessToken, project ? { project } : {}, ua)
    if (!res) continue
    const text = await res.text().catch(() => '')
    if (res.ok && hasQuotaGroups(text)) return { body: narrowSummary(text), status: res.status }
    if (res.ok) empty ??= { body: null, status: res.status }
    else last = { body: null, status: res.status }
  }
  return empty ?? last
}

/**
 * One flavour's probe. `installed` rides along so a card can say "the client is
 * gone" when that is established; it is never persisted (see the cache store).
 */
export async function probeAntigravity(deps: ProbeDeps, flavourKey: unknown): Promise<QuotaOutcome> {
  if (!isAntigravityFlavour(flavourKey)) return { available: false, reason: 'bad-payload' }
  const installed = installedOf(deps, flavourKey)
  const withInstalled = (outcome: QuotaOutcome): QuotaOutcome => ({ ...outcome, installed })

  const creds = await readStoredCredentials(deps, flavourKey)
  if (!creds) return withInstalled({ available: false, reason: 'no-auth-file' })

  const now = (deps.now ?? Date.now)()
  const accessToken = creds.accessToken
  // Google binds a refresh token to the client that issued it, and the client
  // pair lives inside Antigravity's own bundle — redistributing another
  // application's credentials is out of scope here. A stale token therefore
  // reports `reauth`: the IDE refreshes on launch, so reopening it fixes the card.
  if (creds.expiresAt > 0 && creds.expiresAt <= now + 60_000) {
    return withInstalled({ available: false, reason: 'reauth' })
  }

  const ua = await userAgent(deps)
  try {
    const project = await loadProject(deps, accessToken, ua)
    const summary = await fetchSummary(deps, accessToken, project, ua)
    if (summary.body != null) return withInstalled({ available: true, body: summary.body })
    if (summary.status === 401 || summary.status === 403) {
      return withInstalled({ available: false, reason: `http-${summary.status}` })
    }
    const fromModels = await fetchModels(deps, accessToken, project, ua)
    if (fromModels != null) return withInstalled({ available: true, body: JSON.stringify(fromModels) })
    return withInstalled({ available: false, reason: summary.status > 0 ? `http-${summary.status}` : 'no-groups' })
  } catch (error) {
    return withInstalled({ available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' })
  }
}

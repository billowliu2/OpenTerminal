/**
 * Subscription-quota service (P7a): one scheduler over the 25 card probes.
 *
 * Behaviour that matters:
 *  - concurrency is capped at {@link QUOTA_CONCURRENCY} (2). Several probes cost
 *    a child process or a locked SQLite database; fanning all of them out at once
 *    would starve the app's own work and trip the vendors' rate limits.
 *  - a short in-memory cache: a success lives {@link QUOTA_CACHE_MS}, a failure
 *    {@link QUOTA_FAIL_CACHE_MS}, so re-entering the page is free but a login
 *    completed in a CLI shows up quickly.
 *  - `force` bypasses the cache AND bumps a generation number: an old in-flight
 *    probe that settles after the forced one started must not write its stale
 *    failure back over the fresh result.
 *  - each probe is isolated (`try/catch` + timeout); one card's failure never
 *    touches another's reading.
 *
 * Only a successful outcome reaches the snapshot store; `onSnapshotUpdated` is
 * the hook `refresh.ts` turns into an alert re-derive.
 */

import type {
  ManualCredentialCard,
  QuotaOutcome,
  QuotaSnapshot,
  SubscriptionSettings
} from '../../../shared/usage/subscriptionCards'
import { SUBSCRIPTION_CARD_KEYS, isKnownSubscriptionKey, isManualCredentialCard } from '../../../shared/usage/subscriptionCards'
import {
  QuotaSnapshotStore,
  SubscriptionSettingsStore,
  defaultQuotaCachePath,
  defaultSubscriptionSettingsPath
} from './store'
import { probeCodex } from './probes/codex'
import { probeClaude, probeGemini, probeGrok } from './probes/claudeGeminiGrok'
import { probeTrae, probeTraeIntl } from './probes/trae'
import { probeKimi } from './probes/kimi'
import { probeAntigravity } from './probes/antigravity'
import {
  probeCline,
  probeCopilot,
  probeCursor,
  probeJetBrains,
  probeKilo,
  probeKiro,
  probeWindsurf
} from './probes/localPlans'
import { probeQoder } from './probes/qoder'
import { probeAmp, probeDevin, probeFactory } from './probes/cliAndVendors'
import { probeOpendesign, probePastedCard } from './probes/consoleCards'
import type { ProbeDeps } from './probes/shared'

/** Probes that spawn a child process or open a database: keep the fan-out small. */
export const QUOTA_CONCURRENCY = 2
/** A success is reused for two minutes; the page is re-entered far more often. */
export const QUOTA_CACHE_MS = 2 * 60_000
/** A failure is reused briefly, so a signed-in CLI is picked up on the next visit. */
export const QUOTA_FAIL_CACHE_MS = 45_000
/** Per-probe wall clock: a hung socket or child must not hold the batch. */
export const QUOTA_PROBE_TIMEOUT_MS = 15_000

export interface QuotaProbeResult {
  key: string
  at: number
  result: QuotaOutcome
}

export interface SubscriptionQuotaServiceDeps
  extends Omit<ProbeDeps, 'fetchImpl'> {
  /** Defaults to Electron's `net.fetch` at the call site; required in tests. */
  fetchImpl: ProbeDeps['fetchImpl']
  /** `<userData>/usage-subscriptions.json` */
  settingsPath?: string
  /** `<userData>/usage-quota-cache.json` */
  cachePath?: string
  /** `<userData>` — the base for the two default paths */
  userDataPath: string
  /** Called after a successful probe has been persisted. */
  onSnapshotUpdated?: (key: string) => void
  onError?: (scope: string, error: unknown) => void
  /**
   * Test seam: replace one card's probe. Production never passes this — the
   * concurrency cap, the cache TTLs and the generation guard are timing
   * behaviour that cannot be exercised against real vendor endpoints.
   */
  probes?: Partial<Record<string, (deps: ProbeDeps) => Promise<QuotaOutcome>>>
}

export interface SubscriptionQuotaService {
  /** Public settings + the current snapshot (painted before any probe). */
  getState(): { settings: SubscriptionSettings; snapshot: QuotaSnapshot }
  /** Update `enabled` / `order`; returns the new settings. */
  updateSettings(partial: unknown): SubscriptionSettings
  /** Probe one card; a failure never overwrites the stored good reading. */
  probeCard(cardKey: string, force?: boolean): Promise<QuotaProbeResult>
  /** Probe every enabled card with the shared concurrency cap. */
  probeEnabled(force?: boolean): Promise<QuotaProbeResult[]>
  /** Encrypt and store a manually pasted credential; drops that card's cache. */
  saveCredential(cardKey: unknown, rawText: unknown): { ok: true } | { ok: false; reason: string }
  /** Clear one card's credential and its cached reading. */
  clearCredential(cardKey: unknown): void
  /** The current snapshot (read-only copy). */
  getSnapshot(): QuotaSnapshot
  /** The parsed settings (public shape only). */
  getSettings(): SubscriptionSettings
  /** Persist any queued cache write (quit path / tests). */
  flush(): void
}

/** A simple counting semaphore; `acquire` resolves when a slot frees up. */
function createSemaphore(limit: number): { acquire: () => Promise<() => void> } {
  let active = 0
  const waiters: Array<() => void> = []
  const release = (): void => {
    active -= 1
    const next = waiters.shift()
    if (next) {
      active += 1
      next()
    }
  }
  const acquire = (): Promise<() => void> =>
    new Promise((resolve) => {
      const grant = (): void => {
        let released = false
        resolve(() => {
          if (released) return
          released = true
          release()
        })
      }
      if (active < limit) {
        active += 1
        grant()
      } else {
        waiters.push(() => {
          // The slot was already counted when the waiter was promoted.
          grant()
        })
      }
    })
  return { acquire }
}

/** Race a promise against a timeout, so one probe cannot hold a slot forever. */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(onTimeout())
    }, ms)
    // A background probe must never hold the process open.
    timer.unref()
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(onTimeout())
      }
    )
  })
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length) as R[]
  let index = 0
  const workers: Promise<void>[] = []
  for (let slot = 0; slot < Math.min(limit, items.length); slot += 1) {
    workers.push(
      (async () => {
        for (;;) {
          const current = index
          index += 1
          if (current >= items.length) return
          results[current] = await fn(items[current] as T)
        }
      })()
    )
  }
  await Promise.all(workers)
  return results
}

export function createSubscriptionQuotaService(deps: SubscriptionQuotaServiceDeps): SubscriptionQuotaService {
  const settingsStore = new SubscriptionSettingsStore(
    deps.settingsPath ?? defaultSubscriptionSettingsPath(deps.userDataPath)
  )
  const snapshotStore = new QuotaSnapshotStore(deps.cachePath ?? defaultQuotaCachePath(deps.userDataPath), deps.now)
  snapshotStore.init()

  const now = (): number => (deps.now ?? Date.now)()

  /** cardKey → { at, ttl, result }; only in-memory, never persisted. */
  const cache = new Map<string, { at: number; ttl: number; result: QuotaOutcome }>()
  /** One in-flight promise per card, so two callers share one probe. */
  const inflight = new Map<string, Promise<QuotaProbeResult>>()
  /** Bumped by `force`: a probe from an older generation may not write results. */
  let generation = 0
  const gate = createSemaphore(QUOTA_CONCURRENCY)

  function reportError(scope: string, error: unknown): void {
    try {
      deps.onError?.(scope, error)
    } catch {
      // A reporter must never break the caller.
    }
  }

  function manualCredential(cardKey: ManualCredentialCard): string | null {
    const raw = settingsStore.getCredential(cardKey)
    if (raw == null) return null
    return raw
  }

  async function runProbe(cardKey: string): Promise<QuotaOutcome> {
    const override = deps.probes?.[cardKey]
    if (override) return override(deps)
    switch (cardKey) {
      case 'codex':
        return probeCodex(deps)
      case 'claude':
        return probeClaude(deps)
      case 'gemini':
        return probeGemini(deps)
      case 'grok':
        return probeGrok(deps)
      case 'trae':
        return probeTrae(deps)
      case 'trae-intl':
        return probeTraeIntl(deps)
      case 'kimi':
        return probeKimi(deps)
      case 'antigravity-ide':
      case 'antigravity':
      case 'antigravity-cli':
        return probeAntigravity(deps, cardKey === 'antigravity-ide' ? 'ide' : cardKey === 'antigravity' ? 'app' : 'cli')
      case 'cursor':
        return probeCursor(deps)
      case 'copilot':
        return probeCopilot(deps)
      case 'qoder':
        return probeQoder(deps)
      case 'cline':
        return probeCline(deps)
      case 'jetbrains':
        return probeJetBrains(deps)
      case 'windsurf':
        return probeWindsurf(deps)
      case 'kiro':
        return probeKiro(deps)
      case 'kilo':
        return probeKilo(deps)
      case 'factory':
        return probeFactory(deps)
      case 'devin':
        return probeDevin(deps)
      case 'amp':
        return probeAmp(deps)
      case 'opendesign':
        return probeOpendesign(deps, manualCredential('opendesign'))
      case 'alibaba':
      case 'qwen':
      case 'alitoken': {
        const raw = manualCredential(cardKey)
        if (raw == null) return { available: false, reason: 'no-auth' }
        return probePastedCard(deps, raw, cardKey)
      }
      default:
        return { available: false, reason: 'unknown-card' }
    }
  }

  async function probe(cardKey: string, force: boolean): Promise<QuotaProbeResult> {
    if (!isKnownSubscriptionKey(cardKey)) {
      return { key: cardKey, at: now(), result: { available: false, reason: 'unknown-card' } }
    }
    if (!force) {
      const hit = cache.get(cardKey)
      if (hit && now() - hit.at < hit.ttl) return { key: cardKey, at: hit.at, result: hit.result }
    }
    const pending = inflight.get(cardKey)
    if (pending && !force) return pending

    const startedAt = now()
    const myGeneration = generation
    const run = (async (): Promise<QuotaProbeResult> => {
      const release = await gate.acquire()
      try {
        // A probe that throws is a `probe-failed`, not a timeout: the timeout
        // wrapper swallows rejections, so the distinction has to be made here.
        const attempt = Promise.resolve()
          .then(() => runProbe(cardKey))
          .catch((error: unknown) => {
            reportError(`probe:${cardKey}`, error)
            return { available: false, reason: 'probe-failed' } satisfies QuotaOutcome
          })
        const result = await withTimeout<QuotaOutcome>(attempt, QUOTA_PROBE_TIMEOUT_MS, () => ({
          available: false,
          reason: 'timeout'
        }))
        const at = now()
        // A forced probe bumped the generation: this run's verdict describes an
        // older attempt and must not overwrite the fresh one (neither the cache
        // nor the snapshot).
        if (myGeneration !== generation) return { key: cardKey, at, result }
        cache.set(cardKey, { at, ttl: result.available ? QUOTA_CACHE_MS : QUOTA_FAIL_CACHE_MS, result })
        if (result.available) {
          try {
            snapshotStore.save(cardKey, result)
          } catch (error) {
            reportError('snapshot-save', error)
          }
          try {
            deps.onSnapshotUpdated?.(cardKey)
          } catch (error) {
            reportError('snapshot-hook', error)
          }
        }
        return { key: cardKey, at, result }
      } catch (error) {
        reportError(`probe:${cardKey}`, error)
        const failure: QuotaOutcome = { available: false, reason: 'probe-failed' }
        if (myGeneration === generation) {
          cache.set(cardKey, { at: startedAt, ttl: QUOTA_FAIL_CACHE_MS, result: failure })
        }
        return { key: cardKey, at: startedAt, result: failure }
      } finally {
        release()
      }
    })()

    inflight.set(cardKey, run)
    try {
      return await run
    } finally {
      // Identity check: a forced probe replaced the entry while this one ran.
      if (inflight.get(cardKey) === run) inflight.delete(cardKey)
    }
  }

  function getSettings(): SubscriptionSettings {
    return settingsStore.getSettings()
  }

  function updateSettings(partial: unknown): SubscriptionSettings {
    const next = settingsStore.updateSettings(partial)
    // A card switched off loses its cached reading? No — the snapshot keeps the
    // last good reading, and `subscriptionAlertSources` filters by `enabled`.
    return next
  }

  function saveCredential(cardKey: unknown, rawText: unknown): { ok: true } | { ok: false; reason: string } {
    if (!isManualCredentialCard(cardKey)) return { ok: false, reason: 'invalid-card' }
    const saved = settingsStore.saveCredential(cardKey, rawText)
    if (!saved.ok) return saved
    cache.delete(cardKey)
    snapshotStore.drop(cardKey)
    return { ok: true }
  }

  function clearCredential(cardKey: unknown): void {
    if (!isManualCredentialCard(cardKey)) return
    settingsStore.clearCredential(cardKey)
    cache.delete(cardKey)
    snapshotStore.drop(cardKey)
  }

  function forceBump(): void {
    generation += 1
  }

  async function probeCard(cardKey: string, force = false): Promise<QuotaProbeResult> {
    if (force) {
      forceBump()
      inflight.delete(cardKey)
    }
    return probe(cardKey, force)
  }

  async function probeEnabled(force = false): Promise<QuotaProbeResult[]> {
    if (force) forceBump()
    const settings = settingsStore.getSettings()
    const keys = settings.enabled.filter((key) => isKnownSubscriptionKey(key))
    const results = await mapLimit(keys, QUOTA_CONCURRENCY, (key) => probe(key, force))
    // A manual-credential card with no credential is an honest "not configured"
    // rather than a probe that touches the network.
    for (const key of SUBSCRIPTION_CARD_KEYS) {
      if (!isManualCredentialCard(key) || !settings.enabled.includes(key)) continue
      if (settings.credentials[key] === true) continue
      if (!results.some((entry) => entry.key === key)) {
        results.push({ key, at: now(), result: { available: false, reason: 'no-auth' } })
      }
    }
    return results
  }

  function getSnapshot(): QuotaSnapshot {
    return snapshotStore.read()
  }

  function getState(): { settings: SubscriptionSettings; snapshot: QuotaSnapshot } {
    return { settings: settingsStore.getSettings(), snapshot: snapshotStore.read() }
  }

  function flush(): void {
    snapshotStore.flush()
  }

  return {
    getState,
    updateSettings,
    probeCard,
    probeEnabled,
    saveCredential,
    clearCredential,
    getSnapshot,
    getSettings,
    flush
  }
}

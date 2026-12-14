/**
 * Snapshot history store (<userData>/usage-snapshots.json).
 *
 * Keyed by the immutable `UsageAccount.id`, NOT by the public
 * `accountKey(providerId, index)`. The source project keyed its localStorage
 * store by provider-index and needed a two-phase rename map to keep history
 * from jumping between accounts whenever the list changed; a stable account id
 * removes that class of bug entirely. `createUsageService.getSnapshots()` is
 * the only place the current public key is mapped back to the stable id.
 *
 * Writes are best-effort: a snapshot file that cannot be written must never
 * fail a refresh, fail a broadcast, or stop the cache from being persisted.
 */

import {
  deleteSnapshotAccount,
  recordSnapshot,
  sanitizeSnapshotStore,
  type AccountSnapshot,
  type SnapshotMetricLike,
  type SnapshotStore
} from '../../shared/usage/snapshots'
import { readJson, writeJson } from '../store'

export interface SnapshotRecordInput {
  accountId: string
  metrics: readonly SnapshotMetricLike[] | undefined
  at: number
}

export function defaultUsageSnapshotsPath(userDataPath: string): string {
  return `${userDataPath}/usage-snapshots.json`
}

export class UsageSnapshotsStore {
  private readonly file: string
  private readonly now: () => number
  private store: SnapshotStore

  constructor(file: string, now: () => number = Date.now) {
    this.file = file
    this.now = now
    this.store = sanitizeSnapshotStore(readJson(file), this.now())
  }

  /** Re-read the file (tests / recovery). Malformed content degrades to {}. */
  reload(): void {
    this.store = sanitizeSnapshotStore(readJson(this.file), this.now())
  }

  /** Copy of one account's history, oldest first. */
  get(accountId: string): AccountSnapshot[] {
    const list = this.store[accountId.trim()]
    return list ? list.slice() : []
  }

  /** Record one observation; throttling / retention / caps live in shared. */
  record(accountId: string, metrics: readonly SnapshotMetricLike[] | undefined, at?: number): void {
    this.recordMany([{ accountId, metrics, at: at ?? this.now() }])
  }

  /**
   * Record several accounts with ONE file write. The refresh path records every
   * successful account in a single pass, so 19 accounts do not rewrite a
   * multi-megabyte file 19 times.
   */
  recordMany(entries: readonly SnapshotRecordInput[]): void {
    let next = this.store
    for (const entry of entries) {
      next = recordSnapshot(next, entry.accountId, entry.metrics, entry.at)
    }
    if (next === this.store) return
    this.store = next
    this.persist()
  }

  /** Drop one account's history (account deletion). */
  delete(accountId: string): void {
    const next = deleteSnapshotAccount(this.store, accountId.trim())
    if (next === this.store) return
    this.store = next
    this.persist()
  }

  private persist(): void {
    try {
      writeJson(this.file, this.store)
    } catch {
      // Snapshots are best-effort; the in-memory copy stays usable and the
      // next successful write picks the whole store up again.
    }
  }
}

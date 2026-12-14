import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Dropdown, Select, Spin, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import { PlusOutlined, ReloadOutlined, SettingOutlined } from '@ant-design/icons'

import { DEFAULT_LANGUAGE, t } from '@shared/i18n'
import type { UsageProviderMeta } from '@shared/usage'
import { SUBSCRIPTION_CARDS, isManualCredentialCard } from '@shared/usage/subscriptionCards'
import { summarizeSubscriptionCard } from '@shared/usage/subscriptionSummarizers'
import { useSettingsStore } from '@renderer/settings/store'
import { useUsageStore } from './usageStore'
import { formatAgo, type RelativeTime } from './accountsViewModel'
import {
  applyPlanOrder,
  buildPlanCards,
  mergeVisibleOrder,
  moveKey,
  type PlanCard
} from './plansViewModel'
import { PlanCardView } from './PlanCard'
import { AccountDrawer } from './AccountDrawer'
import { SubscriptionCardView } from './SubscriptionCard'
import { SubscriptionManageDrawer } from './SubscriptionManageDrawer'
import {
  moveSubscriptionCard,
  reorderSubscriptionCard,
  subscriptionCardStatus,
  visibleSubscriptionCards,
  type SubscriptionCardViewLike
} from './subscriptionsViewModel'
import { useSubscriptionStore } from './subscriptionsStore'
import './usage.css'

const ALL_PROVIDERS = 'all'
const ALL_ACCOUNTS = 'all'
/** One low-frequency tick for every countdown on the page. */
const TICK_MS = 30_000

const DATE_LOCALES: Record<string, string> = {
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  en: 'en-US',
  ja: 'ja-JP'
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

function providerInitial(name: string): string {
  const trimmed = name.trim()
  return trimmed.length > 0 ? trimmed[0].toUpperCase() : '?'
}

function providerByName(a: UsageProviderMeta, b: UsageProviderMeta): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
}

function agoText(ago: RelativeTime | null): string {
  if (!ago) return t('usage.accounts.never')
  if (ago.unit === 'now') return t('usage.time.justNow')
  if (ago.unit === 'minute') return t('usage.time.minutes', { n: ago.value })
  if (ago.unit === 'hour') return t('usage.time.hours', { n: ago.value })
  return t('usage.time.days', { n: ago.value })
}

/** Stable identity of a filtered grid row (accountKey), never the array index. */
function cardKeys(cards: readonly PlanCard[]): string[] {
  return cards.map((card) => card.key)
}

/**
 * Plans workspace (P2 + P7b).
 *
 * Two independent blocks share the page:
 *
 * - API-key plan cards, built from `buildPlanCards` and ordered by
 *   `planOrder`. Dragging reorders only the visible (filtered) slots.
 * - Official subscription cards (P7b), whose data comes from the main process
 *   snapshot. They render whenever the page is hydrated — an install with no
 *   API-key account still needs a way to reach them.
 *
 * Both grids are drag-sortable and both carry per-card arrow buttons as the
 * keyboard equivalent.
 */
export function PlansView(): React.JSX.Element {
  const providers = useUsageStore((s) => s.providers)
  const accounts = useUsageStore((s) => s.accounts)
  const results = useUsageStore((s) => s.results)
  const settings = useUsageStore((s) => s.settings)
  const lastRefreshAt = useUsageStore((s) => s.lastRefreshAt)
  const hydrated = useUsageStore((s) => s.hydrated)
  const refreshing = useUsageStore((s) => s.refreshing)
  const error = useUsageStore((s) => s.error)
  const clearError = useUsageStore((s) => s.clearError)
  const hydrate = useUsageStore((s) => s.hydrate)

  const subSettings = useSubscriptionStore((s) => s.settings)
  const subSnapshot = useSubscriptionStore((s) => s.snapshot)
  const subFailures = useSubscriptionStore((s) => s.failures)
  const subProbing = useSubscriptionStore((s) => s.probing)
  const subHydrated = useSubscriptionStore((s) => s.hydrated)
  const subError = useSubscriptionStore((s) => s.error)
  const subClearError = useSubscriptionStore((s) => s.clearError)
  const hydrateSubscriptions = useSubscriptionStore((s) => s.hydrate)

  const language = useSettingsStore((s) => s.settings.system.language ?? DEFAULT_LANGUAGE)

  const { message } = App.useApp()
  const rootRef = useRef<HTMLDivElement>(null)
  const [now, setNow] = useState(() => Date.now())
  const [inView, setInView] = useState(true)
  const [pageHidden, setPageHidden] = useState(false)
  const [providerFilter, setProviderFilter] = useState(ALL_PROVIDERS)
  const [accountFilter, setAccountFilter] = useState(ALL_ACCOUNTS)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [createProviderId, setCreateProviderId] = useState<string | null>(null)
  const [ordering, setOrdering] = useState(false)
  const [subOrdering, setSubOrdering] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const [subAnnouncement, setSubAnnouncement] = useState('')
  const [draggingKey, setDraggingKey] = useState<string | null>(null)
  const [dropKey, setDropKey] = useState<string | null>(null)
  const [subManageOpen, setSubManageOpen] = useState(false)
  const [subFocusKey, setSubFocusKey] = useState<string | null>(null)
  const [subDraggingKey, setSubDraggingKey] = useState<string | null>(null)
  const [subDropKey, setSubDropKey] = useState<string | null>(null)
  const dragKeyRef = useRef<string | null>(null)
  const subDragKeyRef = useRef<string | null>(null)
  const busyRef = useRef(false)
  const subBusyRef = useRef(false)
  const autoProbedRef = useRef(false)

  useEffect(() => {
    void hydrate()
    void hydrateSubscriptions()
  }, [hydrate, hydrateSubscriptions])

  // Countdowns only tick while the page is actually painted: the usage
  // workspace stays mounted when another workspace mode is active, so mount
  // alone is not enough. IntersectionObserver reports display:none subtrees as
  // not intersecting; visibilitychange covers a minimized/hidden window.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const sync = (): void => setPageHidden(document.hidden)
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])

  useEffect(() => {
    const element = rootRef.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[0]
      if (entry) setInView(entry.isIntersecting)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!inView || pageHidden) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS)
    return () => window.clearInterval(timer)
  }, [inView, pageHidden])

  const sortedProviders = useMemo(() => [...providers].sort(providerByName), [providers])
  const cards = useMemo(
    () => buildPlanCards(providers, accounts, results, settings.alerts.thresholds.highUsagePct),
    [providers, accounts, results, settings.alerts.thresholds.highUsagePct]
  )
  const ordered = useMemo(() => applyPlanOrder(cards, settings.planOrder), [cards, settings.planOrder])
  const accountOptions = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const card of cards) {
      if (seen.has(card.accountName)) continue
      seen.add(card.accountName)
      out.push(card.accountName)
    }
    return out
  }, [cards])

  // A filter value whose option disappeared falls back to "all" instead of
  // leaving an empty grid with no visible reason.
  const activeProvider =
    providerFilter !== ALL_PROVIDERS && sortedProviders.some((p) => p.id === providerFilter)
      ? providerFilter
      : ALL_PROVIDERS
  const activeAccount =
    accountFilter !== ALL_ACCOUNTS && accountOptions.includes(accountFilter)
      ? accountFilter
      : ALL_ACCOUNTS

  const filtered = useMemo(
    () =>
      ordered.filter((card) => {
        if (activeProvider !== ALL_PROVIDERS && card.providerId !== activeProvider) return false
        if (activeAccount !== ALL_ACCOUNTS && card.accountName !== activeAccount) return false
        return true
      }),
    [ordered, activeProvider, activeAccount]
  )

  // ---- subscription cards --------------------------------------------------

  const subs = useMemo(() => visibleSubscriptionCards(subSettings), [subSettings])

  /**
   * One canonical view per enabled card. The snapshot entry is the last known
   * good reading; a card with none paints the honest "unavailable" state.
   */
  const subViews = useMemo(() => {
    const out = new Map<string, { view: SubscriptionCardViewLike | null; at: number | null }>()
    for (const card of subs) {
      const entry = subSnapshot[card.key]
      if (!entry) {
        out.set(card.key, { view: null, at: null })
        continue
      }
      // The probe already narrows the payload to the fields the summarizer
      // reads; summarising again keeps one parser for card and alerts.
      const view = summarizeSubscriptionCard(card.key, entry.result)
      out.set(card.key, { view, at: entry.at })
    }
    return out
  }, [subs, subSnapshot])

  // One non-forced probe of the enabled cards the first time the page is
  // actually painted. The main process caches for 2 minutes (45 s on failure),
  // so re-entering the page does not hammer the vendors.
  useEffect(() => {
    if (autoProbedRef.current) return
    if (!subHydrated || !inView || pageHidden) return
    if (subSettings.enabled.length === 0) {
      autoProbedRef.current = true
      return
    }
    autoProbedRef.current = true
    void useSubscriptionStore.getState().probeEnabled(false)
  }, [subHydrated, inView, pageHidden, subSettings.enabled.length])

  const persistOrder = async (visibleKeys: string[], position: number): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setOrdering(true)
    try {
      const full = cardKeys(ordered)
      const merged = mergeVisibleOrder(full, visibleKeys)
      await useUsageStore.getState().setSettings({ planOrder: merged })
      setAnnouncement(t('usage.plans.position', { position: position + 1, total: visibleKeys.length }))
    } catch (err) {
      message.error(t('usage.plans.orderSaveFailed', { message: errorText(err) }))
    } finally {
      busyRef.current = false
      setOrdering(false)
    }
  }

  const persistSubOrder = async (order: string[], position: number): Promise<void> => {
    if (subBusyRef.current) return
    subBusyRef.current = true
    setSubOrdering(true)
    try {
      await useSubscriptionStore.getState().setSettings({ order })
      setSubAnnouncement(
        t('usage.subscriptions.page.position', { position: position + 1, total: subs.length })
      )
    } catch (err) {
      message.error(t('usage.subscriptions.page.orderSaveFailed', { message: errorText(err) }))
    } finally {
      subBusyRef.current = false
      setSubOrdering(false)
    }
  }

  const moveCard = (card: PlanCard, delta: -1 | 1): void => {
    const keys = cardKeys(filtered)
    const from = keys.indexOf(card.key)
    const to = from + delta
    if (from < 0 || to < 0 || to >= keys.length) return
    void persistOrder(moveKey(keys, from, to), to)
  }

  const moveSub = (cardKey: string, delta: -1 | 1): void => {
    const keys = subs.map((card) => card.key)
    const from = keys.indexOf(cardKey)
    const to = from + delta
    if (from < 0 || to < 0 || to >= keys.length) return
    void persistSubOrder(moveSubscriptionCard(subSettings, cardKey, delta), to)
  }

  const clearDrag = (): void => {
    dragKeyRef.current = null
    setDraggingKey(null)
    setDropKey(null)
  }

  const clearSubDrag = (): void => {
    subDragKeyRef.current = null
    setSubDraggingKey(null)
    setSubDropKey(null)
  }

  const handleDragStart = (event: React.DragEvent<HTMLDivElement>, card: PlanCard): void => {
    if (busyRef.current) {
      event.preventDefault()
      return
    }
    // A press that starts on a button is a click, not a drag.
    if ((event.target as HTMLElement).closest('button')) {
      event.preventDefault()
      return
    }
    dragKeyRef.current = card.key
    setDraggingKey(card.key)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', card.key)
  }

  const handleSubDragStart = (event: React.DragEvent<HTMLDivElement>, cardKey: string): void => {
    if (subBusyRef.current) {
      event.preventDefault()
      return
    }
    if ((event.target as HTMLElement).closest('button')) {
      event.preventDefault()
      return
    }
    subDragKeyRef.current = cardKey
    setSubDraggingKey(cardKey)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', cardKey)
  }

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>, card: PlanCard): void => {
    const from = dragKeyRef.current
    if (from === null) return
    if (from === card.key) {
      if (dropKey !== null) setDropKey(null)
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (dropKey !== card.key) setDropKey(card.key)
  }

  const handleSubDragOver = (event: React.DragEvent<HTMLDivElement>, cardKey: string): void => {
    const from = subDragKeyRef.current
    if (from === null) return
    if (from === cardKey) {
      if (subDropKey !== null) setSubDropKey(null)
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (subDropKey !== cardKey) setSubDropKey(cardKey)
  }

  const handleDrop = (event: React.DragEvent<HTMLDivElement>, card: PlanCard): void => {
    event.preventDefault()
    const fromKey = dragKeyRef.current
    clearDrag()
    if (fromKey === null || fromKey === card.key) return
    const keys = cardKeys(filtered)
    const from = keys.indexOf(fromKey)
    const to = keys.indexOf(card.key)
    if (from < 0 || to < 0) return
    void persistOrder(moveKey(keys, from, to), to)
  }

  const handleSubDrop = (event: React.DragEvent<HTMLDivElement>, cardKey: string): void => {
    event.preventDefault()
    const fromKey = subDragKeyRef.current
    clearSubDrag()
    if (fromKey === null || fromKey === cardKey) return
    const keys = subs.map((card) => card.key)
    const to = keys.indexOf(cardKey)
    if (keys.indexOf(fromKey) < 0 || to < 0) return
    void persistSubOrder(reorderSubscriptionCard(subSettings, fromKey, cardKey), to)
  }

  const openCreate = (providerId: string | null): void => {
    setCreateProviderId(providerId)
    setDrawerOpen(true)
  }

  const closeDrawer = (): void => {
    setDrawerOpen(false)
    setCreateProviderId(null)
  }

  const openSubManage = (cardKey: string | null): void => {
    setSubFocusKey(cardKey)
    setSubManageOpen(true)
  }

  const handleRefresh = async (): Promise<void> => {
    try {
      // Accounts and subscription cards refresh together: one button, one wait.
      await Promise.all([
        useUsageStore.getState().refresh(),
        useSubscriptionStore.getState().probeEnabled(true)
      ])
      message.success(t('usage.accounts.refreshed'))
    } catch (err) {
      message.error(t('usage.accounts.refreshFailed', { message: errorText(err) }))
    }
  }

  const handleRefreshSubs = async (): Promise<void> => {
    try {
      await useSubscriptionStore.getState().probeEnabled(true)
      message.success(t('usage.subscriptions.page.refreshed'))
    } catch (err) {
      message.error(t('usage.subscriptions.page.refreshFailed', { message: errorText(err) }))
    }
  }

  const addMenu: MenuProps = {
    className: 'usage-provider-menu',
    items: sortedProviders.map((provider) => ({
      key: provider.id,
      label: (
        <div className="usage-provider-option">
          <span className="usage-avatar" aria-hidden>
            {providerInitial(provider.name)}
          </span>
          <span className="usage-provider-option-text">
            <span className="usage-provider-option-name">{provider.name}</span>
            <span className="usage-provider-option-tagline">{t(provider.taglineKey)}</span>
          </span>
        </div>
      )
    })),
    onClick: ({ key }) => openCreate(key)
  }

  const addButton = (primary = true): React.JSX.Element => (
    <Dropdown menu={addMenu} trigger={['click']} disabled={sortedProviders.length === 0}>
      <Button type={primary ? 'primary' : 'default'} icon={<PlusOutlined />}>
        {t('usage.accounts.add')}
      </Button>
    </Dropdown>
  )

  const asOf = lastRefreshAt !== undefined ? formatAgo(lastRefreshAt, now) : null
  const dateLocale = DATE_LOCALES[language] ?? 'en-US'
  const subProbingAny = Object.values(subProbing).some((value) => value === true)

  // Newest snapshot across the enabled cards: the "data as of" line for the
  // subscription block. Per-card ages are on the cards themselves.
  let subAsOf: number | null = null
  for (const card of subs) {
    const at = subSnapshot[card.key]?.at
    if (typeof at !== 'number' || !Number.isFinite(at)) continue
    if (subAsOf === null || at > subAsOf) subAsOf = at
  }

  return (
    <div className="usage-plans" ref={rootRef}>
      <div className="usage-plans-head">
        <div className="usage-plans-heading">
          <div className="usage-plans-title">{t('usage.plans.title')}</div>
          <div className="usage-plans-subtitle">{t('usage.plans.subtitle')}</div>
          {asOf && (
            <div className="usage-plans-asof">
              {t('usage.accounts.dataAsOf', { time: agoText(asOf) })}
            </div>
          )}
        </div>
        <div className="usage-plans-actions">
          <Select
            size="small"
            className="usage-plans-filter"
            aria-label={t('usage.plans.filterProvider')}
            value={activeProvider}
            onChange={(value: string) => setProviderFilter(value)}
            options={[
              { value: ALL_PROVIDERS, label: t('usage.plans.allProviders') },
              ...sortedProviders.map((provider) => ({ value: provider.id, label: provider.name }))
            ]}
          />
          <Select
            size="small"
            className="usage-plans-filter"
            aria-label={t('usage.plans.filterAccount')}
            value={activeAccount}
            onChange={(value: string) => setAccountFilter(value)}
            options={[
              { value: ALL_ACCOUNTS, label: t('usage.plans.allAccounts') },
              ...accountOptions.map((name) => ({ value: name, label: name }))
            ]}
          />
          <Tooltip title={t('usage.subscriptions.page.manage')}>
            <Button icon={<SettingOutlined />} onClick={() => openSubManage(null)}>
              {t('usage.subscriptions.page.manage')}
            </Button>
          </Tooltip>
          <Button
            icon={<ReloadOutlined />}
            loading={refreshing || subProbingAny}
            onClick={() => void handleRefresh()}
          >
            {t('usage.accounts.refresh')}
          </Button>
          {addButton()}
        </div>
      </div>

      {(error || subError) && (
        <Alert
          className="usage-plans-error"
          type="error"
          showIcon
          closable
          onClose={() => {
            clearError()
            subClearError()
          }}
          message={error || subError}
        />
      )}

      {!hydrated ? (
        <div className="usage-plans-loading">
          <Spin />
        </div>
      ) : (
        <div className="usage-plans-scroll">
          <section className="usage-plans-section">
            <div className="usage-plans-section-head">
              <div className="usage-plans-section-title">{t('usage.plans.accountsSection')}</div>
              {cards.length === 0 && addButton(false)}
            </div>
            {cards.length === 0 ? (
              <div className="usage-plans-compact-empty">
                <div className="usage-empty-title">
                  {accounts.length === 0 ? t('usage.plans.emptyTitle') : t('usage.plans.noActiveTitle')}
                </div>
                <div className="usage-empty-hint">
                  {accounts.length === 0 ? t('usage.plans.emptyDesc') : t('usage.plans.noActiveDesc')}
                </div>
              </div>
            ) : filtered.length === 0 ? (
              <div className="usage-plans-compact-empty">
                <div className="usage-empty-title">{t('usage.plans.filterEmpty')}</div>
                <Button
                  onClick={() => {
                    setProviderFilter(ALL_PROVIDERS)
                    setAccountFilter(ALL_ACCOUNTS)
                  }}
                >
                  {t('usage.plans.filterReset')}
                </Button>
              </div>
            ) : (
              <>
                {filtered.length > 1 && (
                  <p className="usage-plans-hint">{t('usage.plans.reorderHint')}</p>
                )}
                <div className="usage-plans-grid" role="list">
                  {filtered.map((card, index) => (
                    <div
                      key={card.key}
                      role="listitem"
                      className={`usage-plan-slot${card.key === draggingKey ? ' is-dragging' : ''}${
                        card.key === dropKey ? ' is-drop-target' : ''
                      }${ordering ? ' is-ordering' : ''}`}
                      draggable={!ordering}
                      onDragStart={(event) => handleDragStart(event, card)}
                      onDragOver={(event) => handleDragOver(event, card)}
                      onDrop={(event) => handleDrop(event, card)}
                      onDragEnd={clearDrag}
                    >
                      <PlanCardView
                        card={card}
                        now={now}
                        locale={dateLocale}
                        orderIndex={index}
                        orderTotal={filtered.length}
                        ordering={ordering}
                        canMoveUp={index > 0}
                        canMoveDown={index < filtered.length - 1}
                        onMove={(delta) => moveCard(card, delta)}
                      />
                    </div>
                  ))}
                </div>
                <div aria-live="polite" className="usage-plans-announce">
                  {announcement}
                </div>
              </>
            )}
          </section>

          <section className="usage-plans-section">
            <div className="usage-plans-section-head">
              <div className="usage-plans-section-heading">
                <div className="usage-plans-section-title">{t('usage.subscriptions.page.title')}</div>
                <div className="usage-plans-section-subtitle">
                  {t('usage.subscriptions.page.subtitle')}
                </div>
                <div className="usage-plans-section-count">
                  {t('usage.subscriptions.page.enabledCount', {
                    enabled: subs.length,
                    total: SUBSCRIPTION_CARDS.length
                  })}
                  <span className="usage-plans-section-asof">
                    {' · '}
                    {subProbingAny
                      ? t('usage.subscriptions.page.refreshing')
                      : subAsOf !== null
                        ? t('usage.subscriptions.page.asOf', { time: agoText(formatAgo(subAsOf, now)) })
                        : t('usage.subscriptions.page.never')}
                  </span>
                </div>
              </div>
              <div className="usage-plans-section-actions">
                <Button
                  size="small"
                  icon={<ReloadOutlined />}
                  loading={subProbingAny}
                  onClick={() => void handleRefreshSubs()}
                >
                  {t('usage.subscriptions.page.refresh')}
                </Button>
                <Button size="small" icon={<SettingOutlined />} onClick={() => openSubManage(null)}>
                  {t('usage.subscriptions.page.manage')}
                </Button>
              </div>
            </div>

            {!subHydrated ? (
              <div className="usage-plans-compact-empty">
                <Spin />
              </div>
            ) : subs.length === 0 ? (
              <div className="usage-plans-compact-empty">
                <div className="usage-empty-title">{t('usage.subscriptions.page.emptyTitle')}</div>
                <div className="usage-empty-hint">{t('usage.subscriptions.page.emptyHint')}</div>
                <Button icon={<SettingOutlined />} onClick={() => openSubManage(null)}>
                  {t('usage.subscriptions.page.manage')}
                </Button>
              </div>
            ) : (
              <>
                {subs.length > 1 && (
                  <p className="usage-plans-hint">{t('usage.subscriptions.page.reorderHint')}</p>
                )}
                <div className="usage-plans-grid" role="list">
                  {subs.map((card, index) => {
                    const entry = subViews.get(card.key) ?? { view: null, at: null }
                    const status = subscriptionCardStatus(
                      entry.view,
                      entry.at,
                      subProbing[card.key] === true,
                      now
                    )
                    return (
                      <div
                        key={card.key}
                        role="listitem"
                        className={`usage-plan-slot${card.key === subDraggingKey ? ' is-dragging' : ''}${
                          card.key === subDropKey ? ' is-drop-target' : ''
                        }${subOrdering ? ' is-ordering' : ''}`}
                        draggable={!subOrdering}
                        onDragStart={(event) => handleSubDragStart(event, card.key)}
                        onDragOver={(event) => handleSubDragOver(event, card.key)}
                        onDrop={(event) => handleSubDrop(event, card.key)}
                        onDragEnd={clearSubDrag}
                      >
                        <SubscriptionCardView
                          cardKey={card.key}
                          view={entry.view}
                          snapshotAt={entry.at}
                          failure={subFailures[card.key] ?? null}
                          probing={status.status === 'probing'}
                          now={now}
                          locale={dateLocale}
                          credentialConfigured={
                            isManualCredentialCard(card.key) &&
                            subSettings.credentials[card.key] === true
                          }
                          orderIndex={index}
                          orderTotal={subs.length}
                          ordering={subOrdering}
                          canMoveUp={index > 0}
                          canMoveDown={index < subs.length - 1}
                          onMove={(delta) => moveSub(card.key, delta)}
                          onProbe={() => void useSubscriptionStore.getState().probeCard(card.key, true)}
                          onConfigure={() => openSubManage(card.key)}
                        />
                      </div>
                    )
                  })}
                </div>
                <div aria-live="polite" className="usage-plans-announce">
                  {subAnnouncement}
                </div>
              </>
            )}
          </section>
        </div>
      )}

      <AccountDrawer
        open={drawerOpen}
        account={null}
        providers={providers}
        initialProviderId={createProviderId}
        onClose={closeDrawer}
      />
      <SubscriptionManageDrawer
        open={subManageOpen}
        focusKey={subFocusKey}
        onClose={() => {
          setSubManageOpen(false)
          setSubFocusKey(null)
        }}
      />
    </div>
  )
}

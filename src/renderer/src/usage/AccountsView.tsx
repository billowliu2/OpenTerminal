import { useEffect, useMemo, useState } from 'react'
import { Alert, App, Button, Dropdown, Popconfirm, Select, Spin, Switch, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'

import { t } from '@shared/i18n'
import {
  USAGE_REFRESH_MINUTES,
  type UsageAccount,
  type UsageProviderMeta,
  type UsageResult
} from '@shared/usage'
import {
  formatAgo,
  formatResultSummary,
  groupAccounts,
  type AccountGroupEntry,
  type RelativeTime
} from './accountsViewModel'
import { AccountDrawer } from './AccountDrawer'
import { useUsageStore } from './usageStore'
import './usage.css'

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

function providerInitial(name: string): string {
  const trimmed = name.trim()
  return trimmed.length > 0 ? trimmed[0].toUpperCase() : '?'
}

function truncate(text: string, max = 72): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function agoText(ago: RelativeTime | null, neverKey = 'usage.accounts.never'): string {
  if (!ago) return t(neverKey)
  if (ago.unit === 'now') return t('usage.time.justNow')
  if (ago.unit === 'minute') return t('usage.time.minutes', { n: ago.value })
  if (ago.unit === 'hour') return t('usage.time.hours', { n: ago.value })
  return t('usage.time.days', { n: ago.value })
}

function providerByName(a: UsageProviderMeta, b: UsageProviderMeta): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
}

/**
 * Accounts section of the plans workspace (P1b).
 *
 * Reads everything through `useUsageStore`; the store owns IPC, the single
 * USAGE_CHANGED subscription and error state. This component only groups rows
 * (`groupAccounts` is memoized on the two stable store slices) and renders.
 */
export function AccountsView(): React.JSX.Element {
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

  const { message } = App.useApp()
  const [now, setNow] = useState(() => Date.now())
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editing, setEditing] = useState<UsageAccount | null>(null)
  const [createProviderId, setCreateProviderId] = useState<string | null>(null)

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  // Keep "3 minutes ago" honest without re-rendering on every tick.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const sortedProviders = useMemo(() => [...providers].sort(providerByName), [providers])
  const groups = useMemo(() => groupAccounts(providers, accounts), [providers, accounts])

  const openCreate = (providerId: string | null): void => {
    setEditing(null)
    setCreateProviderId(providerId)
    setDrawerOpen(true)
  }

  const openEdit = (account: UsageAccount): void => {
    setEditing(account)
    setCreateProviderId(null)
    setDrawerOpen(true)
  }

  const closeDrawer = (): void => {
    setDrawerOpen(false)
    setEditing(null)
    setCreateProviderId(null)
  }

  const handleRefresh = async (): Promise<void> => {
    try {
      await useUsageStore.getState().refresh()
      message.success(t('usage.accounts.refreshed'))
    } catch (err) {
      message.error(t('usage.accounts.refreshFailed', { message: errorText(err) }))
    }
  }

  const handleToggle = async (
    entry: AccountGroupEntry<UsageAccount>,
    enabled: boolean
  ): Promise<void> => {
    const account = entry.account
    try {
      await useUsageStore.getState().saveAccount({
        id: account.id,
        providerId: account.providerId,
        enabled,
        ...(account.label !== undefined ? { label: account.label } : {}),
        ...(account.regionId !== undefined ? { regionId: account.regionId } : {})
      })
    } catch (err) {
      message.error(t('usage.accounts.toggleFailed', { message: errorText(err) }))
    }
  }

  const handleDelete = async (entry: AccountGroupEntry): Promise<void> => {
    try {
      await useUsageStore.getState().deleteAccount(entry.account.id)
    } catch (err) {
      message.error(t('usage.accounts.deleteFailed', { message: errorText(err) }))
    }
  }

  const handleInterval = async (minutes: number): Promise<void> => {
    try {
      await useUsageStore.getState().setSettings({ refreshMinutes: minutes })
    } catch (err) {
      message.error(t('usage.accounts.settingsFailed', { message: errorText(err) }))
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

  const statusNode = (result: UsageResult | undefined): React.JSX.Element => {
    const summary = formatResultSummary(result)
    if (summary.kind === 'error') {
      const text = summary.errorText ?? t(summary.textKey)
      return (
        <Tooltip title={text}>
          <span className="usage-status usage-status-error">{truncate(text)}</span>
        </Tooltip>
      )
    }
    const className =
      summary.kind === 'ok'
        ? 'usage-status usage-status-ok'
        : summary.kind === 'unconfigured'
          ? 'usage-status usage-status-warn'
          : 'usage-status usage-status-idle'
    return <span className={className}>{t(summary.textKey)}</span>
  }

  const asOf = lastRefreshAt !== undefined ? formatAgo(lastRefreshAt, now) : null

  return (
    <div className="usage-accounts">
      <div className="usage-accounts-head">
        <div className="usage-accounts-heading">
          <div className="usage-accounts-title">{t('usage.accounts.title')}</div>
          <div className="usage-accounts-subtitle">{t('usage.accounts.subtitle')}</div>
          {asOf && (
            <div className="usage-accounts-asof">
              {t('usage.accounts.dataAsOf', { time: agoText(asOf) })}
            </div>
          )}
        </div>
        <div className="usage-accounts-actions">
          <label className="usage-interval">
            <span className="usage-interval-label">{t('usage.accounts.refreshInterval')}</span>
            <Select
              size="small"
              className="usage-interval-select"
              value={settings.refreshMinutes}
              options={USAGE_REFRESH_MINUTES.map((minutes) => ({
                value: minutes,
                label:
                  minutes === 0
                    ? t('usage.accounts.intervalManual')
                    : t('usage.accounts.intervalMinutes', { n: minutes })
              }))}
              onChange={(value: number) => void handleInterval(value)}
            />
          </label>
          <Button icon={<ReloadOutlined />} loading={refreshing} onClick={() => void handleRefresh()}>
            {t('usage.accounts.refresh')}
          </Button>
          {addButton()}
        </div>
      </div>

      {error && (
        <Alert
          className="usage-accounts-error"
          type="error"
          showIcon
          closable
          onClose={clearError}
          message={error}
        />
      )}

      {!hydrated ? (
        <div className="usage-accounts-loading">
          <Spin />
        </div>
      ) : groups.length === 0 ? (
        <div className="usage-accounts-empty">
          <div className="usage-empty-title">{t('usage.accounts.emptyTitle')}</div>
          <div className="usage-empty-hint">{t('usage.accounts.emptyHint')}</div>
          {addButton(false)}
        </div>
      ) : (
        <div className="usage-accounts-list">
          {groups.map((group) => (
            <section className="usage-account-group" key={group.provider.id}>
              <header className="usage-group-head">
                <span className="usage-avatar" aria-hidden>
                  {providerInitial(group.provider.name)}
                </span>
                <span className="usage-group-name">{group.provider.name}</span>
                <span className="usage-group-count">
                  {t('usage.accounts.groupCount', { count: group.accounts.length })}
                </span>
              </header>
              <div className="usage-account-rows">
                {group.accounts.map((entry) => {
                  const account = entry.account
                  const result = results[entry.resultKey]
                  const fetchedAt = result?.fetchedAt
                  const ago = fetchedAt !== undefined ? formatAgo(fetchedAt, now) : null
                  const name =
                    entry.displayName.kind === 'label'
                      ? entry.displayName.value
                      : t('usage.accounts.defaultLabel', { n: entry.displayName.ordinal })
                  return (
                    <div
                      className={`usage-account-row${account.enabled ? '' : ' is-disabled'}`}
                      key={account.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => openEdit(account)}
                      onKeyDown={(event) => {
                        // Nested controls (switch/buttons) handle their own keys.
                        if (event.target !== event.currentTarget) return
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          openEdit(account)
                        }
                      }}
                    >
                      <div className="usage-account-main">
                        <span className="usage-account-name">{name}</span>
                        <span
                          className={`usage-key-state${account.hasKey ? ' is-configured' : ''}`}
                        >
                          {account.hasKey
                            ? t('usage.accounts.keyConfigured')
                            : t('usage.accounts.keyMissing')}
                        </span>
                      </div>
                      <div className="usage-account-meta">
                        <span className="usage-account-enabled">
                          {account.enabled
                            ? t('usage.accounts.enabled')
                            : t('usage.accounts.disabled')}
                        </span>
                        <span className="usage-account-last">
                          {t('usage.accounts.lastSuccess', {
                            time: fetchedAt !== undefined ? agoText(ago) : t('usage.accounts.never')
                          })}
                        </span>
                        {account.hasKey ? (
                          statusNode(result)
                        ) : (
                          <span className="usage-status usage-status-warn">
                            {t('usage.accounts.result.unconfigured')}
                          </span>
                        )}
                      </div>
                      <div className="usage-account-actions">
                        <Switch
                          size="small"
                          checked={account.enabled}
                          onClick={(_, event) => event.stopPropagation()}
                          onChange={(checked) => void handleToggle(entry, checked)}
                        />
                        <Button
                          size="small"
                          type="text"
                          icon={<EditOutlined />}
                          aria-label={t('usage.accounts.edit')}
                          onClick={(event) => {
                            event.stopPropagation()
                            openEdit(account)
                          }}
                        />
                        <Popconfirm
                          title={t('usage.accounts.deleteTitle')}
                          description={t('usage.accounts.deleteConfirm', { name })}
                          okText={t('common.delete')}
                          cancelText={t('common.cancel')}
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void handleDelete(entry)}
                        >
                          <Button
                            size="small"
                            type="text"
                            danger
                            icon={<DeleteOutlined />}
                            aria-label={t('common.delete')}
                            onClick={(event) => event.stopPropagation()}
                          />
                        </Popconfirm>
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      <AccountDrawer
        open={drawerOpen}
        account={editing}
        providers={providers}
        initialProviderId={createProviderId}
        onClose={closeDrawer}
      />
    </div>
  )
}

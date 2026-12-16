import { useEffect, useMemo, useState } from 'react'
import { App, Badge, Segmented, Switch, Tooltip } from 'antd'
import { BellOutlined } from '@ant-design/icons'

import { t } from '@shared/i18n'
import { alertDetail, alertTitle } from '@shared/usage/alertText'
import { EMPTY_LOCAL_TREND, toLocalTrendData } from '@shared/usage/localUsage'
import { AccountsView } from './AccountsView'
import { AgentsView } from './AgentsView'
import { AlertsView } from './AlertsView'
import { PlansView } from './PlansView'
import { TrendsView } from './TrendsView'
import {
  takePendingAlerts,
  useUsageStore
} from './usageStore'
import './usage.css'

/**
 * Plans (usage) workspace — section shell for accounts / plans / trends /
 * alerts (P4) / agents.
 *
 * The five views are page-level sections of ONE workspace, not four more
 * workspaces: the workspace mode (terminal / ssh / usage) is the only thing the
 * icon rail switches.
 *
 * The workspace stays mounted for the whole session (it is hidden, not
 * unmounted, when another mode is active), which is what makes it the right
 * host for the alert notification: a refresh that fires while the user is in a
 * terminal still pops the alert.
 */

/** The five sections of the plans workspace. */
type UsageTab = 'accounts' | 'plans' | 'trends' | 'alerts' | 'agents'

interface UsageTabDef {
  value: UsageTab
  labelKey: string
}

const USAGE_TABS: UsageTabDef[] = [
  { value: 'accounts', labelKey: 'usage.nav.accounts' },
  { value: 'plans', labelKey: 'usage.nav.plans' },
  { value: 'trends', labelKey: 'usage.nav.trends' },
  { value: 'alerts', labelKey: 'usage.nav.alerts' },
  { value: 'agents', labelKey: 'usage.nav.agents' }
]

export function UsageWorkspace(): React.JSX.Element {
  const [tab, setTab] = useState<UsageTab>('accounts')
  const hydrate = useUsageStore((s) => s.hydrate)
  const unread = useUsageStore((s) => s.unread)
  const alertSettings = useUsageStore((s) => s.settings.alerts)
  const setAlertSettings = useUsageStore((s) => s.setAlertSettings)
  const localUsage = useUsageStore((s) => s.localUsage)
  const { notification } = App.useApp()

  // P6: the scan result drives the trends page's model/credits views. Derived
  // once here so the memo identity only changes when the scan really changed
  // (EMPTY_LOCAL_TREND is the stable no-data value the page defaults to).
  const localTrend = useMemo(
    () => (localUsage.dailySeries.length > 0 ? toLocalTrendData(localUsage) : EMPTY_LOCAL_TREND),
    [localUsage]
  )

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  // "Agent settings…" in the new-terminal launcher switches the workspace to
  // the usage mode and asks for the agents tab through one named window event:
  // the launcher lives in the workspace tree and does not share state with
  // this (always-mounted) workspace.
  useEffect(() => {
    const onOpenAgents = (): void => setTab('agents')
    window.addEventListener('openterminal:usage:openAgents', onOpenAgents)
    return () => window.removeEventListener('openterminal:usage:openAgents', onOpenAgents)
  }, [])

  // The trends tab reads the same scan result, so the cached payload is loaded
  // with the workspace rather than only when the agents tab is opened first.
  // This only reads the cache; the scan itself stays with the card.
  const hydrateLocalUsage = useUsageStore((s) => s.hydrateLocalUsage)
  useEffect(() => {
    void hydrateLocalUsage()
  }, [hydrateLocalUsage])

  // In-app notification host. The queue lives in the store and is drained here
  // once per broadcast, so a re-render (or a second mount) cannot replay a popup
  // and a hydrate never replays the stored history — only rows that became live
  // in this round are queued at all. The settings are read at display time: the
  // main process publishes the UsageState (carrying the master switch) before
  // it derives and broadcasts the alert set, so re-enabling alerts is visible
  // here even when both events arrive back to back.
  useEffect(() => {
    const { api } = window
    if (api?.onUsageAlertsChanged === undefined) return
    let cancelled = false
    const drain = (): void => {
      if (cancelled) return
      const state = useUsageStore.getState()
      const pending = takePendingAlerts()
      if (pending.length === 0) return
      if (!state.settings.alerts.enabled || !state.settings.alerts.desktopPopup) return
      for (const alert of pending) {
        if (alert.resolved === true) continue
        const detail = alertDetail(alert, t, Date.now())
        notification.open({
          key: `usage-alert:${alert.id}`,
          message: alertTitle(alert, t),
          description: detail ?? undefined,
          placement: 'bottomRight',
          duration: 8,
          onClick: () => setTab('alerts')
        })
      }
    }
    const unsubscribe = api.onUsageAlertsChanged(() => {
      // Deferred one microtask: the store's own listener queues the new rows,
      // and listener order between the two subscriptions is not something this
      // component should depend on.
      queueMicrotask(drain)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [notification])

  const bodyClass =
    tab === 'accounts'
      ? ' is-accounts'
      : tab === 'plans'
        ? ' is-plans'
        : tab === 'trends'
          ? ' is-trends'
          : tab === 'alerts'
            ? ' is-alerts'
            : tab === 'agents'
              ? ' is-agents'
              : ''

  const badgeLabel =
    unread > 0 ? t('usage.alerts.unreadBadge', { n: unread }) : t('usage.alerts.noUnreadBadge')

  return (
    <div className="usage-workspace">
      <div className="usage-workspace-nav">
        <Segmented
          value={tab}
          onChange={(value) => setTab(value as UsageTab)}
          options={USAGE_TABS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
        />
        <div className="usage-workspace-nav-extra">
          <Tooltip title={badgeLabel}>
            <button
              type="button"
              className="usage-alert-bell"
              aria-label={badgeLabel}
              onClick={() => setTab('alerts')}
            >
              <Badge count={unread} size="small" offset={[2, -2]}>
                <BellOutlined />
              </Badge>
            </button>
          </Tooltip>
          <Tooltip title={t('usage.alerts.masterTooltip')}>
            <label className="usage-alert-master">
              <span>{t('usage.alerts.masterLabel')}</span>
              <Switch
                size="small"
                checked={alertSettings.enabled}
                onChange={(value) => {
                  void setAlertSettings({ enabled: value }).catch(() => {
                    // The store keeps the previous settings on failure; the
                    // alert page surfaces the error text.
                  })
                }}
              />
            </label>
          </Tooltip>
        </div>
      </div>
      <div className={`usage-workspace-body${bodyClass}`}>
        {tab === 'accounts' ? (
          <AccountsView />
        ) : tab === 'plans' ? (
          <PlansView />
        ) : tab === 'trends' ? (
          <TrendsView localTrend={localTrend} />
        ) : tab === 'alerts' ? (
          <AlertsView />
        ) : (
          <AgentsView />
        )}
      </div>
    </div>
  )
}

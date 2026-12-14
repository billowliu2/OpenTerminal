import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react'
import { Alert, App, Button, Empty, InputNumber, Segmented, Spin, Switch } from 'antd'
import {
  BellOutlined,
  CheckCircleOutlined,
  InfoCircleOutlined,
  LockOutlined,
  ReloadOutlined,
  WarningOutlined
} from '@ant-design/icons'

import { t } from '@shared/i18n'
import type { UsageAlertItem, UsageAlertKind, UsageAlertLevel } from '@shared/usage/alerts'
import {
  USAGE_ALERT_HIGH_USAGE_PCT_RANGE,
  USAGE_ALERT_LOW_BALANCE_CURRENCIES,
  USAGE_ALERT_LOW_BALANCE_MAX,
  USAGE_ALERT_RESET_SOON_MIN_RANGE
} from '@shared/usage/alerts'
import { alertDetail, alertTitle } from '@shared/usage/alertText'
import { alertAgo, parseThresholdInput, thresholdChanged, visibleAlerts } from './alertsViewModel'
import { useUsageStore } from './usageStore'
import { PushChannelsSection } from './PushChannelsSection'
import './usage.css'

/** Row age / countdown tick. One timer for the page, paused when it is hidden. */
const TICK_MS = 30_000

const KIND_ICON: Record<UsageAlertKind, typeof InfoCircleOutlined> = {
  'window-reset': BellOutlined,
  'window-restored': CheckCircleOutlined,
  'high-usage': LockOutlined,
  'low-balance': InfoCircleOutlined
}

const LEVEL_ICON: Record<UsageAlertLevel, typeof InfoCircleOutlined> = {
  danger: WarningOutlined,
  warning: WarningOutlined,
  info: InfoCircleOutlined
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

function agoText(firstSeenAt: number, now: number): string {
  const ago = alertAgo(firstSeenAt, now)
  if (!ago) return ''
  if (ago.unit === 'now') return t('usage.time.justNow')
  if (ago.unit === 'minute') return t('usage.time.minutes', { n: ago.value })
  if (ago.unit === 'hour') return t('usage.time.hours', { n: ago.value })
  return t('usage.time.days', { n: ago.value })
}

interface AlertRowProps {
  alert: UsageAlertItem
  now: number
  onRead: (id: string) => void
}

function AlertRow({ alert, now, onRead }: AlertRowProps): React.JSX.Element {
  const translator = (key: string, params?: Record<string, string | number>): string =>
    t(key, params)
  const detail = alertDetail(alert, translator, now)
  const KindIcon = KIND_ICON[alert.kind] ?? InfoCircleOutlined
  const LevelIcon = LEVEL_ICON[alert.level] ?? InfoCircleOutlined
  const resolved = alert.resolved === true
  return (
    <li className={`usage-alert-row level-${alert.level}${resolved ? ' is-resolved' : ''}`}>
      <button
        type="button"
        className="usage-alert-row-btn"
        onClick={() => {
          if (!alert.read) onRead(alert.id)
        }}
        aria-label={alertTitle(alert, translator)}
      >
        {!alert.read && <span aria-hidden="true" className="usage-alert-unread-bar" />}
        <span className={`usage-alert-icon level-${alert.level}`}>
          <LevelIcon />
        </span>
        <span className="usage-alert-main">
          <span className="usage-alert-title">
            <KindIcon className="usage-alert-kind-icon" />
            {alertTitle(alert, translator)}
          </span>
          {detail !== null && <span className="usage-alert-detail">{detail}</span>}
        </span>
        <span className="usage-alert-meta">
          {resolved && <span className="usage-alert-resolved">{t('usage.alerts.resolved')}</span>}
          <span className="usage-alert-time">{agoText(alert.firstSeenAt, now)}</span>
        </span>
      </button>
    </li>
  )
}

interface ThresholdFieldProps {
  value: number
  label: string
  min: number
  max?: number
  step?: number | 'any'
  onCommit: (value: number) => void
}

/**
 * A threshold that types like a text box and commits like a setting.
 *
 * Writing on every keystroke made the clamp rewrite what was being typed (`1`
 * became `5`, `9` became `50`, so `100` could never be entered, and clearing the
 * field wrote the lower bound because `Number('')` is 0). The draft stays
 * local; blur commits, Enter merely blurs so the commit runs exactly once
 * (Enter also fires blur, and a state set inside the Enter handler is not
 * guaranteed to have flushed by then), Escape restores the stored value, and
 * an empty or non-numeric field writes nothing at all.
 */
function ThresholdField({
  value,
  label,
  min,
  max,
  step,
  onCommit
}: ThresholdFieldProps): React.JSX.Element {
  const [draft, setDraft] = useState<number | null>(null)
  const escaping = useRef(false)
  // antd's InputNumber attaches onKeyDown to its root div, so the key event's
  // currentTarget is not the input. The ref is the input itself (InputNumberRef
  // exposes blur()), which is what Enter has to blur.
  const inputRef = useRef<ComponentRef<typeof InputNumber>>(null)

  const commit = (): void => {
    if (escaping.current) {
      escaping.current = false
      setDraft(null)
      return
    }
    if (draft === null) return
    const parsed = parseThresholdInput(String(draft))
    setDraft(null)
    if (thresholdChanged(parsed, value) && parsed !== null) onCommit(parsed)
  }

  return (
    <InputNumber
      ref={inputRef}
      className="usage-alert-threshold"
      size="small"
      aria-label={label}
      min={min}
      {...(max !== undefined ? { max } : {})}
      {...(step !== undefined ? { step } : {})}
      value={draft ?? value}
      onChange={(next) => {
        // Typing again after an Escape arms a fresh commit.
        escaping.current = false
        setDraft(typeof next === 'number' ? next : null)
      }}
      onBlur={commit}
      onPressEnter={() => inputRef.current?.blur()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          escaping.current = true
          setDraft(null)
        }
      }}
    />
  )
}

/**
 * Alerts section of the plans workspace (P4).
 *
 * Reads the alert slice of `useUsageStore`; every write goes through the store
 * (IPC → main process, which owns the file and the restore timers). The list
 * shows live rows and resolved history; a click marks one row read, and the
 * unread filter deliberately excludes resolved rows.
 */
export function AlertsView(): React.JSX.Element {
  const alerts = useUsageStore((s) => s.alerts)
  const alertsHydrated = useUsageStore((s) => s.alertsHydrated)
  const settings = useUsageStore((s) => s.settings)
  const hydrated = useUsageStore((s) => s.hydrated)
  const error = useUsageStore((s) => s.error)
  const hydrate = useUsageStore((s) => s.hydrate)
  const markAlertsRead = useUsageStore((s) => s.markAlertsRead)
  const setAlertSettings = useUsageStore((s) => s.setAlertSettings)

  const { message } = App.useApp()
  const [filter, setFilter] = useState<'all' | 'unread'>('all')
  const [now, setNow] = useState(() => Date.now())
  const [pageHidden, setPageHidden] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(true)

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const sync = (): void => setPageHidden(document.hidden)
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])

  // The usage workspace stays mounted while another mode is active
  // (`display: none`), so mount alone is not enough to justify a timer.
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

  const thresholds = settings.alerts.thresholds
  const visible = useMemo(() => visibleAlerts(alerts, filter), [alerts, filter])
  const hasUnread = alerts.some((alert) => !alert.read && alert.resolved !== true)

  const saveThresholds = async (patch: Parameters<typeof setAlertSettings>[0]): Promise<void> => {
    try {
      await setAlertSettings(patch)
    } catch (err) {
      message.error(t('usage.alerts.thresholdsSaveFailed', { message: errorText(err) }))
    }
  }

  const saveLowBalance = async (code: string, value: number): Promise<void> => {
    await saveThresholds({ thresholds: { ...thresholds, lowBalance: { ...thresholds.lowBalance, [code]: value } } })
  }

  const saveChannel = async (
    key: 'desktopPopup' | 'trayBalloon' | 'pushEnabled',
    value: boolean
  ): Promise<void> => {
    try {
      await setAlertSettings({ [key]: value })
    } catch (err) {
      message.error(t('usage.alerts.toggleFailed', { message: errorText(err) }))
    }
  }

  const markRead = (id: string): void => {
    void markAlertsRead(id).catch((err) => {
      message.error(t('usage.alerts.readFailed', { message: errorText(err) }))
    })
  }

  const markAll = (): void => {
    void markAlertsRead('all').catch((err) => {
      message.error(t('usage.alerts.readFailed', { message: errorText(err) }))
    })
  }

  const loading = !hydrated || !alertsHydrated

  return (
    <div className="usage-alerts" ref={rootRef}>
      <div className="usage-alerts-head">
        <div className="usage-alerts-heading">
          <div className="usage-alerts-title">{t('usage.alerts.title')}</div>
          <div className="usage-alerts-subtitle">{t('usage.alerts.subtitle')}</div>
        </div>
        <div className="usage-alerts-actions">
          <Segmented
            size="small"
            value={filter}
            onChange={(value) => setFilter(value === 'unread' ? 'unread' : 'all')}
            options={[
              { value: 'all', label: t('usage.alerts.filterAll') },
              { value: 'unread', label: t('usage.alerts.filterUnread') }
            ]}
          />
          <Button size="small" disabled={!hasUnread} onClick={markAll}>
            {t('usage.alerts.markAllRead')}
          </Button>
        </div>
      </div>

      {error.length > 0 && (
        <Alert
          className="usage-alerts-error"
          type="error"
          showIcon
          message={t('usage.alerts.loadError', { message: error })}
          action={
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void hydrate()}>
              {t('usage.alerts.retry')}
            </Button>
          }
        />
      )}

      <div className="usage-alerts-scroll">
        {loading ? (
          <div className="usage-alerts-loading">
            <Spin />
            <span>{t('usage.alerts.loading')}</span>
          </div>
        ) : visible.length === 0 ? (
          <div className="usage-alerts-empty">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <span className="usage-empty-hint">
                  {alerts.length > 0 ? t('usage.alerts.emptyUnread') : t('usage.alerts.emptyTitle')}
                </span>
              }
            />
            {alerts.length === 0 && (
              <div className="usage-empty-note">{t('usage.alerts.emptyHint')}</div>
            )}
          </div>
        ) : (
          <ul className="usage-alert-list">
            {visible.map((alert) => (
              <AlertRow key={alert.id} alert={alert} now={now} onRead={markRead} />
            ))}
          </ul>
        )}

        <section className="usage-alert-settings">
          <div className="usage-alert-settings-title">{t('usage.alerts.rulesTitle')}</div>
          <div className="usage-alert-settings-hint">{t('usage.alerts.rulesHint')}</div>

          <div className="usage-alert-field-row">
            <span className="usage-alert-field-label">{t('usage.alerts.resetSoonLabel')}</span>
            <ThresholdField
              value={thresholds.resetSoonMin}
              label={t('usage.alerts.resetSoonLabel')}
              min={USAGE_ALERT_RESET_SOON_MIN_RANGE.min}
              max={USAGE_ALERT_RESET_SOON_MIN_RANGE.max}
              step={1}
              onCommit={(value) => void saveThresholds({ thresholds: { ...thresholds, resetSoonMin: value } })}
            />
            <span className="usage-alert-field-unit">{t('usage.alerts.resetSoonUnit')}</span>
          </div>

          <div className="usage-alert-field-row">
            <span className="usage-alert-field-label">{t('usage.alerts.highUsageLabel')}</span>
            <ThresholdField
              value={thresholds.highUsagePct}
              label={t('usage.alerts.highUsageLabel')}
              min={USAGE_ALERT_HIGH_USAGE_PCT_RANGE.min}
              max={USAGE_ALERT_HIGH_USAGE_PCT_RANGE.max}
              step={1}
              onCommit={(value) =>
                void saveThresholds({ thresholds: { ...thresholds, highUsagePct: value } })
              }
            />
            <span className="usage-alert-field-unit">%</span>
          </div>

          <div className="usage-alert-field-row is-multiline">
            <span className="usage-alert-field-label">{t('usage.alerts.lowBalanceLabel')}</span>
            <div className="usage-alert-currency-grid">
              {USAGE_ALERT_LOW_BALANCE_CURRENCIES.map((code) => (
                <label key={code} className="usage-alert-currency">
                  <span className="usage-alert-currency-code">{code}</span>
                  <ThresholdField
                    value={thresholds.lowBalance[code] ?? 0}
                    label={`${t('usage.alerts.lowBalanceLabel')} ${code}`}
                    min={0}
                    max={USAGE_ALERT_LOW_BALANCE_MAX}
                    step="any"
                    onCommit={(value) => void saveLowBalance(code, value)}
                  />
                </label>
              ))}
            </div>
            <span className="usage-alert-field-hint">{t('usage.alerts.lowBalanceHint')}</span>
          </div>

          <div className="usage-alert-settings-title">{t('usage.alerts.channelsTitle')}</div>
          <div className="usage-alert-switches">
            <label className="usage-alert-switch">
              <Switch
                size="small"
                checked={settings.alerts.desktopPopup}
                onChange={(value) => void saveChannel('desktopPopup', value)}
              />
              <span>
                {t('usage.alerts.desktopPopup')}
                <span className="usage-alert-switch-hint">{t('usage.alerts.desktopPopupHint')}</span>
              </span>
            </label>
            <label className="usage-alert-switch">
              <Switch
                size="small"
                checked={settings.alerts.trayBalloon}
                onChange={(value) => void saveChannel('trayBalloon', value)}
              />
              <span>
                {t('usage.alerts.trayBalloon')}
                <span className="usage-alert-switch-hint">{t('usage.alerts.trayBalloonHint')}</span>
              </span>
            </label>
            <label className="usage-alert-switch">
              <Switch
                size="small"
                checked={settings.alerts.pushEnabled}
                onChange={(value) => void saveChannel('pushEnabled', value)}
              />
              <span>
                {t('usage.alerts.pushEnabled')}
                <span className="usage-alert-switch-hint">{t('usage.alerts.pushHint')}</span>
              </span>
            </label>
          </div>
        </section>

        <PushChannelsSection />
      </div>
    </div>
  )
}

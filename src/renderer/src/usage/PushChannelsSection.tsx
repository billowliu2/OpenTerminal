import { useEffect, useMemo, useState } from 'react'
import { App, Button, Empty, Input, Popconfirm, Switch, Tag, Tooltip } from 'antd'
import { DeleteOutlined, ReloadOutlined, SendOutlined } from '@ant-design/icons'

import { t } from '@shared/i18n'
import {
  PUSH_CHANNELS,
  PUSH_CHANNEL_META,
  defaultPushSettings,
  pushChannelMeta,
  type PushChannelDraft,
  type PushChannelId,
  type PushChannelPublic,
  type PushLogEntry,
  type UsagePushSettings
} from '@shared/usage/push'
import { alertAgo } from './alertsViewModel'
import { useUsageStore } from './usageStore'

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

function draftKey(channel: PushChannelId, field: string): string {
  return `${channel}:${field}`
}

function agoLabel(ts: number, now: number): string {
  const ago = alertAgo(ts, now)
  if (!ago) return ''
  if (ago.unit === 'now') return t('usage.time.justNow')
  if (ago.unit === 'minute') return t('usage.time.minutes', { n: ago.value })
  if (ago.unit === 'hour') return t('usage.time.hours', { n: ago.value })
  return t('usage.time.days', { n: ago.value })
}

/** 30s tick so "3 minutes ago" does not freeze until the next log refresh. */
const TICK_MS = 30_000

/**
 * Nine-channel push configuration (P4b).
 *
 * The renderer never receives credential values: the public channel shape has
 * `configured`/`has` flags and a host only, so every input here is a write-only
 * draft. Leaving a field blank and saving keeps the stored value; only the
 * explicit "clear credentials" action drops it. Sends always run in the main
 * process (the renderer CSP has no connect-src), which is also where the
 * cooldown/backoff tables and the bounded attempt log live.
 */
export function PushChannelsSection(): React.JSX.Element {
  const unread = useUsageStore((s) => s.unread)
  const alerts = useUsageStore((s) => s.alerts)
  const { message } = App.useApp()

  const [settings, setSettings] = useState<UsagePushSettings>(() => defaultPushSettings())
  const [logs, setLogs] = useState<PushLogEntry[]>([])
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [enabledDrafts, setEnabledDrafts] = useState<Partial<Record<PushChannelId, boolean>>>({})
  const [busy, setBusy] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())

  const byChannel = useMemo(() => {
    const map = new Map<PushChannelId, PushChannelPublic>()
    for (const channel of settings.channels) map.set(channel.channel, channel)
    return map
  }, [settings])

  const load = async (): Promise<void> => {
    try {
      const [nextSettings, nextLogs] = await Promise.all([
        window.api.usagePushSettingsGet(),
        window.api.usagePushLogsGet()
      ])
      setSettings(nextSettings)
      setLogs(Array.isArray(nextLogs) ? nextLogs : [])
      setError('')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoaded(true)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS)
    return () => window.clearInterval(timer)
  }, [])

  // An auto push is written just after the alert event, so refresh the log
  // once immediately and once after the batch has had time to land.
  useEffect(() => {
    if (!loaded) return
    const refresh = (): void => {
      void window.api
        .usagePushLogsGet()
        .then((next) => {
          if (Array.isArray(next)) setLogs(next)
        })
        .catch(() => {
          // the history is diagnostic; a failed refresh keeps the old list
        })
    }
    const timers = [window.setTimeout(refresh, 0), window.setTimeout(refresh, 2_000)]
    return () => {
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [alerts, loaded])

  const channelOf = (channel: PushChannelId): PushChannelPublic =>
    byChannel.get(channel) ?? {
      channel,
      enabled: false,
      configured: false,
      has: {}
    }

  const enabledOf = (channel: PushChannelId): boolean =>
    enabledDrafts[channel] ?? channelOf(channel).enabled

  const draftOf = (channel: PushChannelId, field: string): string =>
    drafts[draftKey(channel, field)] ?? ''

  const setDraft = (channel: PushChannelId, field: string, value: string): void => {
    setDrafts((current) => {
      const next = { ...current }
      const key = draftKey(channel, field)
      if (value.length === 0) delete next[key]
      else next[key] = value
      return next
    })
  }

  const clearChannelDrafts = (channel: PushChannelId, metaFields: readonly string[]): void => {
    setDrafts((current) => {
      const next = { ...current }
      for (const field of metaFields) delete next[draftKey(channel, field)]
      return next
    })
    setEnabledDrafts((current) => {
      const next = { ...current }
      delete next[channel]
      return next
    })
  }

  const draftFor = (channel: PushChannelId): PushChannelDraft => {
    const meta = pushChannelMeta(channel)
    const draft: PushChannelDraft = { enabled: enabledOf(channel) }
    for (const field of meta.fields) {
      const value = draftOf(channel, field.key).trim()
      if (value.length > 0) draft[field.key] = value
    }
    return draft
  }

  const saveChannel = async (channel: PushChannelId): Promise<void> => {
    setBusy(`${channel}:save`)
    try {
      const next = await window.api.usagePushSettingsSet({
        channels: { [channel]: draftFor(channel) }
      })
      setSettings(next)
      clearChannelDrafts(
        channel,
        pushChannelMeta(channel).fields.map((field) => field.key)
      )
      message.success(t('usage.push.saved'))
      setLogs(await window.api.usagePushLogsGet())
    } catch (err) {
      message.error(t('usage.push.saveFailed', { message: errorText(err) }))
    } finally {
      setBusy('')
    }
  }

  const clearChannel = async (channel: PushChannelId): Promise<void> => {
    setBusy(`${channel}:clear`)
    try {
      const next = await window.api.usagePushSettingsSet({
        channels: { [channel]: { enabled: enabledOf(channel), clearSecrets: true } }
      })
      setSettings(next)
      clearChannelDrafts(
        channel,
        pushChannelMeta(channel).fields.map((field) => field.key)
      )
      message.success(t('usage.push.cleared'))
    } catch (err) {
      message.error(t('usage.push.clearFailed', { message: errorText(err) }))
    } finally {
      setBusy('')
    }
  }

  const testChannel = async (channel: PushChannelId): Promise<void> => {
    setBusy(`${channel}:test`)
    try {
      const result = await window.api.usagePushTest(channel)
      if (result.ok) {
        message.success(t('usage.push.testOk'))
      } else {
        message.error(
          t('usage.push.testFailed', { message: result.error ?? `HTTP ${result.status}` })
        )
      }
      setLogs(await window.api.usagePushLogsGet())
    } catch (err) {
      message.error(t('usage.push.testFailed', { message: errorText(err) }))
    } finally {
      setBusy('')
    }
  }

  const clearLogs = async (): Promise<void> => {
    try {
      await window.api.usagePushLogsClear()
      setLogs([])
      message.success(t('usage.push.logsCleared'))
    } catch (err) {
      message.error(t('usage.push.logsClearFailed', { message: errorText(err) }))
    }
  }

  const configuredCount = settings.channels.filter((channel) => channel.configured).length
  const lastOk = logs.find((entry) => entry.ok)
  const lastFail = logs.find((entry) => !entry.ok)

  return (
    <section className="usage-push">
      <div className="usage-push-head">
        <div>
          <div className="usage-alert-settings-title">{t('usage.push.title')}</div>
          <div className="usage-alert-settings-hint">{t('usage.push.subtitle')}</div>
        </div>
        <div className="usage-push-summary">
          <span>{t('usage.push.configuredCount', { n: configuredCount, total: PUSH_CHANNELS.length })}</span>
          <span>{t('usage.push.unreadCount', { n: unread })}</span>
          {lastOk ? (
            <span className="usage-push-summary-ok">
              {t('usage.push.lastSuccess', { time: agoLabel(lastOk.ts, now) })}
            </span>
          ) : null}
          {lastFail ? (
            <span className="usage-push-summary-fail">
              {t('usage.push.lastFailure', { time: agoLabel(lastFail.ts, now) })}
            </span>
          ) : null}
          {lastOk === undefined && lastFail === undefined ? (
            <span className="usage-push-summary-muted">{t('usage.push.never')}</span>
          ) : null}
        </div>
      </div>

      {error.length > 0 && (
        <div className="usage-push-error">
          <span>{t('usage.push.loadFailed', { message: error })}</span>
          <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()}>
            {t('usage.push.retry')}
          </Button>
        </div>
      )}

      <div className="usage-push-keep-hint">{t('usage.push.keepHint')}</div>

      {!loaded ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('usage.push.loading')} />
      ) : (
        <div className="usage-push-channels">
          {PUSH_CHANNEL_META.map((meta) => {
            const channel = channelOf(meta.id)
            const name = t(meta.nameKey)
            const saving = busy === `${meta.id}:save`
            const testing = busy === `${meta.id}:test`
            const clearing = busy === `${meta.id}:clear`
            const summary = [channel.host, channel.target].filter(Boolean).join(' · ')
            return (
              <div className="usage-push-channel" key={meta.id}>
                <div className="usage-push-channel-head">
                  <div className="usage-push-channel-title">
                    <span className="usage-push-channel-name">{name}</span>
                    <Tag color={channel.configured ? 'green' : 'default'}>
                      {channel.configured ? t('usage.push.configured') : t('usage.push.notConfigured')}
                    </Tag>
                    {summary.length > 0 && <span className="usage-push-channel-host">{summary}</span>}
                  </div>
                  <label className="usage-push-enable">
                    <Switch
                      size="small"
                      checked={enabledOf(meta.id)}
                      onChange={(value) =>
                        setEnabledDrafts((current) => ({ ...current, [meta.id]: value }))
                      }
                    />
                    <span>{t('usage.push.channelEnabled')}</span>
                  </label>
                </div>

                <div className="usage-push-channel-hint">{t(meta.hintKey)}</div>

                <div className="usage-push-fields">
                  {meta.fields.map((field) => {
                    const stored = channel.has[field.key] === true
                    return (
                      <label className="usage-push-field" key={field.key}>
                        <span className="usage-push-field-label">{t(field.labelKey)}</span>
                        <Input
                          size="small"
                          autoComplete="off"
                          value={draftOf(meta.id, field.key)}
                          placeholder={stored ? t('usage.push.fieldStored') : t(field.placeholderKey)}
                          onChange={(event) => setDraft(meta.id, field.key, event.target.value)}
                        />
                      </label>
                    )
                  })}
                </div>

                <div className="usage-push-actions">
                  <Button size="small" type="primary" loading={saving} onClick={() => void saveChannel(meta.id)}>
                    {t('usage.push.save')}
                  </Button>
                  <Tooltip title={channel.configured ? undefined : t('usage.push.notConfigured')}>
                    <Button
                      size="small"
                      icon={<SendOutlined />}
                      disabled={!channel.configured}
                      loading={testing}
                      onClick={() => void testChannel(meta.id)}
                    >
                      {t('usage.push.test')}
                    </Button>
                  </Tooltip>
                  {(channel.configured || Object.keys(channel.has).length > 0) && (
                    <Popconfirm
                      title={t('usage.push.clearTitle')}
                      description={t('usage.push.clearConfirm', { name })}
                      okText={t('usage.push.clear')}
                      cancelText={t('usage.push.cancel')}
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void clearChannel(meta.id)}
                    >
                      <Button size="small" danger icon={<DeleteOutlined />} loading={clearing}>
                        {t('usage.push.clear')}
                      </Button>
                    </Popconfirm>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <div className="usage-push-logs-head">
        <span className="usage-alert-settings-title">{t('usage.push.logsTitle')}</span>
        <Button size="small" disabled={logs.length === 0} onClick={() => void clearLogs()}>
          {t('usage.push.logsClear')}
        </Button>
      </div>

      {logs.length === 0 ? (
        <div className="usage-push-logs-empty">{t('usage.push.logsEmpty')}</div>
      ) : (
        <ul className="usage-push-logs">
          {logs.map((entry) => (
            <li className="usage-push-log" key={entry.id}>
              <span className="usage-push-log-time">{agoLabel(entry.ts, now)}</span>
              <Tag>{t(pushChannelMeta(entry.channel).nameKey)}</Tag>
              <span className="usage-push-log-kind">
                {entry.isTest ? t('usage.push.logTest') : t('usage.push.logAuto')}
              </span>
              <span className={entry.ok ? 'usage-push-log-ok' : 'usage-push-log-fail'}>
                {entry.ok ? t('usage.push.logOk') : t('usage.push.logFail')}
              </span>
              <span className="usage-push-log-count">{t('usage.push.logCount', { n: entry.count })}</span>
              {entry.error && <span className="usage-push-log-error">{entry.error}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

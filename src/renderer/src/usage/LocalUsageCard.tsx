import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Empty, Spin, Tooltip } from 'antd'
import { DownOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons'

import { DEFAULT_LANGUAGE, t } from '@shared/i18n'
import {
  AGENT_LABELS,
  EMPTY_SCAN_REASON,
  detectedClients,
  displayTokens,
  type AgentPeriodVM,
  type AgentRowVM,
  type LocalUsageSummary
} from '@shared/usage/localUsage'
import { useSettingsStore } from '@renderer/settings/store'
import { formatCompactValue } from './charts/format'
import { AgentMark } from './logos'
import { useUsageStore } from './usageStore'
import './usage.css'

/**
 * 本机 Agent 用量卡片（P6）。
 *
 * 数据来自主进程的 tokscale 扫描（`usage:local:scan`）：今日 / 本月 / 累计
 * token 与费用，每行一个检测到数据的客户端，展开看模型明细。扫描组件缺失、
 * 部分客户端降级、扫描失败但有缓存这三种情况都如实标注 —— 绝不把「没扫到」
 * 画成 0。
 *
 * 只渲染有数据的客户端行：33 家全列出来会变成一张空表，而这条卡片回答的是
 * 「这台机器上谁在用」。
 */

function periodText(period: AgentPeriodVM, mode: 'all' | 'no-cache'): string {
  // credits 计费的客户端（Qoder 国际版）没有 token 数字：破折号比 0 诚实
  if (period.tokens === 0 && period.credits > 0) return '—'
  return formatCompactValue(displayTokens(period, mode))
}

function asOfText(ms: number, language: string): string {
  const date = new Date(ms)
  const locale = language === 'zh-TW' ? 'zh-TW' : language === 'ja' ? 'ja-JP' : language === 'en' ? 'en-US' : 'zh-CN'
  const today = new Date()
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  return sameDay ? time : `${date.toLocaleDateString(locale, { month: '2-digit', day: '2-digit' })} ${time}`
}

/** 一次刷新请求的状态提示区（错误 / 降级 / 组件缺失 / 过期） */
function StatusNotes({
  summary,
  error,
  binaryAvailable
}: {
  summary: LocalUsageSummary
  error: string
  binaryAvailable: boolean
}): React.JSX.Element | null {
  const hasData = summary.dailySeries.length > 0
  const notes: Array<{ key: string; tone: 'warn' | 'error'; text: string; detail?: string }> = []

  if (!binaryAvailable) {
    notes.push({
      key: 'missing',
      tone: 'warn',
      text: t('usage.local.componentMissing')
    })
  }
  if (error && error !== EMPTY_SCAN_REASON) {
    notes.push({
      key: 'error',
      tone: hasData ? 'warn' : 'error',
      text: hasData ? t('usage.local.staleNotice') : t('usage.local.scanFailed'),
      detail: error
    })
  }
  if (summary.skippedClients && summary.skippedClients.length > 0) {
    const names = summary.skippedClients.map((id) => AGENT_LABELS[id as keyof typeof AGENT_LABELS] ?? id)
    notes.push({
      key: 'partial',
      tone: 'warn',
      text: t('usage.local.partial', { clients: names.join(', ') }),
      detail: summary.skippedClients
        .map((id) => (summary.skippedDetails?.[id] ? `${id}: ${summary.skippedDetails[id]}` : id))
        .join(' · ')
    })
  }
  if (notes.length === 0) return null

  return (
    <div className="usage-local-notes">
      {notes.map((note) => (
        <div key={note.key} className={`usage-local-note usage-local-note-${note.tone}`}>
          {note.detail ? (
            <Tooltip title={note.detail}>
              <span className="usage-local-note-text">{note.text}</span>
            </Tooltip>
          ) : (
            <span className="usage-local-note-text">{note.text}</span>
          )}
        </div>
      ))}
    </div>
  )
}

function ClientRow({
  row,
  mode,
  expanded,
  onToggle
}: {
  row: AgentRowVM
  mode: 'all' | 'no-cache'
  expanded: boolean
  onToggle: () => void
}): React.JSX.Element {
  const label = AGENT_LABELS[row.client] ?? row.client
  return (
    <div className="usage-local-row">
      <button
        type="button"
        className="usage-local-row-main"
        aria-expanded={expanded}
        aria-label={t('usage.local.expand', { client: label })}
        onClick={onToggle}
      >
        <span className="usage-local-caret" aria-hidden>
          {expanded ? <DownOutlined /> : <RightOutlined />}
        </span>
        <AgentMark client={row.client} name={label} size={26} />
        <span className="usage-local-client">{label}</span>
      </button>
      <div className="usage-local-periods">
        <span className="usage-local-period">{periodText(row.today, mode)}</span>
        <span className="usage-local-period">{periodText(row.month, mode)}</span>
        <span className="usage-local-period">{periodText(row.allTime, mode)}</span>
      </div>
    </div>
  )
}

export function LocalUsageCard(): React.JSX.Element {
  const summary = useUsageStore((s) => s.localUsage)
  const scanning = useUsageStore((s) => s.localScanning)
  const error = useUsageStore((s) => s.localError)
  const hydrated = useUsageStore((s) => s.localHydrated)
  const binaryAvailable = useUsageStore((s) => s.localBinaryAvailable)
  const hydrateLocalUsage = useUsageStore((s) => s.hydrateLocalUsage)
  const scanLocalUsage = useUsageStore((s) => s.scanLocalUsage)
  const language = useSettingsStore((s) => s.settings.system.language ?? DEFAULT_LANGUAGE)
  // Same accounting switch as the trends page (stored in usage settings).
  const mode = useUsageStore((s) => s.settings.displayMode)

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = useCallback((client: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(client)) next.delete(client)
      else next.add(client)
      return next
    })
  }, [])

  // First paint: read the cache, then scan once if there is nothing cached.
  // The scan is the expensive half, so it only runs when the cache cannot
  // answer — a repeat visit shows last scan's figures instantly.
  useEffect(() => {
    void (async () => {
      await hydrateLocalUsage()
      const state = useUsageStore.getState()
      if (state.localUsage.dailySeries.length === 0 && state.localBinaryAvailable) {
        void state.scanLocalUsage()
      }
    })()
  }, [hydrateLocalUsage])

  const clients = useMemo(() => detectedClients(summary), [summary])
  const hasData = clients.length > 0 || summary.dailySeries.length > 0
  const otherCredits = summary.other ? summary.other.all.credits : 0

  return (
    <section className="usage-local" aria-busy={scanning}>
      <div className="usage-local-header">
        <div className="usage-local-heading">
          <h2 className="usage-local-title">{t('usage.local.title')}</h2>
          <p className="usage-local-desc">{t('usage.local.desc')}</p>
        </div>
        <div className="usage-local-actions">
          {summary.scannedAt != null && (
            <span className="usage-local-asof">
              {t('usage.local.asOf', { time: asOfText(summary.scannedAt, language) })}
            </span>
          )}
          <Tooltip title={t('usage.local.refresh')}>
            <Button
              size="small"
              type="text"
              aria-label={t('usage.local.refresh')}
              disabled={scanning}
              onClick={() => void scanLocalUsage()}
              icon={scanning ? <Spin size="small" /> : <ReloadOutlined />}
            />
          </Tooltip>
        </div>
      </div>

      <StatusNotes summary={summary} error={error} binaryAvailable={binaryAvailable} />

      {!hydrated && !hasData ? (
        <div className="usage-local-loading">
          <Spin size="small" />
          <span>{t('usage.local.loading')}</span>
        </div>
      ) : !hasData ? (
        <Empty
          className="usage-local-empty"
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            binaryAvailable
              ? error && error !== EMPTY_SCAN_REASON
                ? t('usage.local.scanFailed')
                : t('usage.local.empty')
              : t('usage.local.componentMissing')
          }
        />
      ) : (
        <>
          <div className="usage-local-totals">
            {[
              { key: 'today', label: t('usage.local.today'), period: summary.todayTotal },
              { key: 'month', label: t('usage.local.month'), period: summary.monthTotal },
              { key: 'all', label: t('usage.local.allTime'), period: summary.allTimeTotal }
            ].map((item) => (
              <div key={item.key} className="usage-local-total">
                <span className="usage-local-total-label">{item.label}</span>
                <span className="usage-local-total-value">{periodText(item.period, mode)}</span>
                <span className="usage-local-total-meta">
                  {item.period.costUsd > 0
                    ? t('usage.local.cost', { amount: item.period.costUsd.toFixed(2) })
                    : item.period.credits > 0
                      ? t('usage.local.credits', { amount: formatCompactValue(item.period.credits) })
                      : t('usage.local.noCost')}
                </span>
              </div>
            ))}
          </div>

          <div className="usage-local-list">
            <div className="usage-local-list-head">
              <span className="usage-local-head-client">{t('usage.local.client')}</span>
              <div className="usage-local-periods">
                <span className="usage-local-period">{t('usage.local.today')}</span>
                <span className="usage-local-period">{t('usage.local.month')}</span>
                <span className="usage-local-period">{t('usage.local.allTime')}</span>
              </div>
            </div>
            {clients.map((row) => (
              <div key={row.client} className="usage-local-client-block">
                <ClientRow
                  row={row}
                  mode={mode}
                  expanded={expanded.has(row.client)}
                  onToggle={() => toggle(row.client)}
                />
                {expanded.has(row.client) && (
                  <div className="usage-local-models">
                    {row.models.length === 0 ? (
                      <p className="usage-local-model-empty">{t('usage.local.noModels')}</p>
                    ) : (
                      row.models.map((model) => (
                        <div key={model.model} className="usage-local-model-row">
                          <span className="usage-local-model-name" title={model.model}>
                            {model.model}
                          </span>
                          <div className="usage-local-periods">
                            <span className="usage-local-period">{periodText(model.today, mode)}</span>
                            <span className="usage-local-period">{periodText(model.month, mode)}</span>
                            <span className="usage-local-period">{periodText(model.allTime, mode)}</span>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            ))}
            {summary.other &&
              (summary.other.all.tokens > 0 || otherCredits > 0) && (
                <div className="usage-local-client-block">
                  <div className="usage-local-row usage-local-row-other">
                    <span className="usage-local-client">{t('usage.local.other')}</span>
                    <div className="usage-local-periods">
                      {[summary.other.today, summary.other.month, summary.other.all].map((period, index) => (
                        <span key={index} className="usage-local-period">
                          {period.tokens > 0
                            ? periodText(period, mode)
                            : period.credits > 0
                              ? t('usage.local.credits', { amount: formatCompactValue(period.credits) })
                              : '—'}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              )}
          </div>
        </>
      )}
    </section>
  )
}

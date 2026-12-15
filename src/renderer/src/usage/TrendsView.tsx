import { useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Select } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'

import { DEFAULT_LANGUAGE, t } from '@shared/i18n'
import type { AccountSnapshot } from '@shared/usage/snapshots'
import {
  getBalanceSeries,
  getConsumedSeries,
  getPercentSeries,
  SNAPSHOT_RETENTION_DAYS
} from '@shared/usage/snapshots'
import {
  RANGE_DAYS,
  bucketWidthDays,
  bucketize,
  buildCumulative,
  buildModelRows,
  computeTotals,
  displayTokens,
  distinctSlots,
  filterByModels,
  groupModelDaily,
  modelColor,
  modelSlots,
  selectTrendSource,
  shortModelName,
  sliceRange,
  todayKey,
  type ModelCompareRow,
  type TrendRange
} from '@shared/usage/trends'
import { useSettingsStore } from '@renderer/settings/store'
import { formatAmount, currencySymbol } from './plansViewModel'
import { StackedBarLineChart } from './charts/StackedBarLineChart'
import { MultiSeriesChart } from './charts/MultiSeriesChart'
import { ModelCompareChart } from './charts/ModelCompareChart'
import { formatCompactValue } from './charts/format'
import {
  EMPTY_LOCAL_TREND,
  buildTrendAccountOptions,
  hasUsableLocalTrend,
  snapshotFallbackPoints,
  snapshotKeysOf,
  snapshotObservationCount,
  type UsageLocalTrendData
} from './trendsViewModel'
import { useUsageStore } from './usageStore'
import './usage.css'

/** How many models the split view draws before it stops being readable */
const SPLIT_SERIES_LIMIT = 8
/** Filter chips listed before the rest are left to the comparison chart */
const FILTER_CHIP_LIMIT = 24
/** Rows the cumulative table lists before folding its tail */
const CUMULATIVE_ROWS = 30
/** The credits series wears one hue of its own; it is the only series plotted. */
const CREDITS_COLOR = 'var(--ot-chart-2, #2dd4bf)'

const DATE_LOCALES: Record<string, string> = {
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  en: 'en-US',
  ja: 'ja-JP'
}

export interface TrendsViewProps {
  /**
   * P6 seam. Until the local agent scan exists, this stays the stable empty
   * value and the page renders provider snapshots. Passing a real object makes
   * the model/credits path available without touching this component.
   */
  localTrend?: UsageLocalTrendData
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

function formatBalance(value: number, currency: string): string {
  return `${currencySymbol(currency)}${formatAmount(value)}`
}

function rankedRows(rows: ModelCompareRow[], metric: 'tokens' | 'calls'): ModelCompareRow[] {
  return [...rows].sort((a, b) =>
    metric === 'tokens' ? b.tokens - a.tokens : b.messages - a.messages
  )
}

/**
 * Usage trends: history of provider snapshots, with the local agent scan
 * (P6) as an optional richer source.
 *
 * Source order is fixed in `selectTrendSource`: scan → local archive →
 * provider snapshots. Model filters and the split view only appear when the
 * charted series really carries per-model rows (`hasModelDetail`). The
 * provider-snapshot UI (account filter, balance/window KPIs, balance and quota
 * charts) only appears when neither local source exists (`snapshotUiEnabled`).
 * The two are never mixed, which is what keeps a snapshot total from being
 * read as a model's usage — and a local archive from being read as a provider
 * balance.
 *
 * Every snapshot figure comes from the main process's stable-id store via
 * `usageGetSnapshots`; this component never persists or synthesises history.
 * Missing observations stay gaps (`null`), never zero.
 */
export function TrendsView({ localTrend = EMPTY_LOCAL_TREND }: TrendsViewProps): React.JSX.Element {
  const providers = useUsageStore((s) => s.providers)
  const accounts = useUsageStore((s) => s.accounts)
  const settings = useUsageStore((s) => s.settings)
  const lastRefreshAt = useUsageStore((s) => s.lastRefreshAt)
  const hydrated = useUsageStore((s) => s.hydrated)
  const refreshing = useUsageStore((s) => s.refreshing)
  const hydrate = useUsageStore((s) => s.hydrate)
  const setSettings = useUsageStore((s) => s.setSettings)
  const language = useSettingsStore((s) => s.settings.system.language ?? DEFAULT_LANGUAGE)
  const { message } = App.useApp()
  const rootRef = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(true)

  const mode = settings.displayMode
  const locale = DATE_LOCALES[language] ?? 'en-US'
  // A local scan/archive series wins the source order. Snapshot figures are
  // only meaningful when no local series exists, so the same predicate gates
  // the query, the account filter and every snapshot-only card.
  const hasLocalSeries = hasUsableLocalTrend(localTrend)
  const snapshotUiEnabled = !hasLocalSeries

  // The grid ends today and the trailing column is partial. A low-frequency
  // clock keeps both true across midnight when no refresh would recompute them.
  const [today, setToday] = useState(todayKey)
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
    if (typeof document === 'undefined' || !inView) return
    let timer: number | undefined
    const tick = (): void => setToday(todayKey())
    const stop = (): void => {
      if (timer !== undefined) {
        window.clearInterval(timer)
        timer = undefined
      }
    }
    const start = (): void => {
      if (timer === undefined) timer = window.setInterval(tick, 60_000)
    }
    const sync = (): void => {
      if (document.hidden) {
        stop()
        return
      }
      tick()
      start()
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', sync)
    }
  }, [inView])

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  const [range, setRange] = useState<TrendRange>(30)
  const [view, setView] = useState<'aggregate' | 'byModel'>('aggregate')
  const [compareMetric, setCompareMetric] = useState<'tokens' | 'calls'>('tokens')
  const [picked, setPicked] = useState<string[]>([])
  const [accountFilter, setAccountFilter] = useState<string[]>([])
  const [snapshots, setSnapshots] = useState<Record<string, AccountSnapshot[]>>({})
  const [snapStatus, setSnapStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [snapError, setSnapError] = useState('')
  const [reloadToken, setReloadToken] = useState(0)
  const requestRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    return () => {
      mountedRef.current = false
      // Invalidate any in-flight snapshot response so a late result cannot
      // overwrite state after unmount.
      requestRef.current += 1
    }
  }, [])

  const accountOptions = useMemo(
    () => buildTrendAccountOptions(providers, accounts),
    [providers, accounts]
  )

  // Drop selections whose account disappeared; an empty list means "all".
  useEffect(() => {
    setAccountFilter((prev) => {
      const live = prev.filter((key) => accountOptions.some((option) => option.key === key))
      return live.length === prev.length ? prev : live
    })
  }, [accountOptions])

  const selectedOptions = useMemo(
    () =>
      accountFilter.length === 0
        ? accountOptions
        : accountOptions.filter((option) => accountFilter.includes(option.key)),
    [accountOptions, accountFilter]
  )
  const selectedKeys = useMemo(() => snapshotKeysOf(selectedOptions), [selectedOptions])
  const selectedSignature = selectedKeys.join('\u0000')
  // Cumulative and "latest" figures live outside the range selector, so the
  // query always asks for the retention window and the chart slices it. The
  // effect still lists `range` so a range change refreshes the data.
  const queryDays = SNAPSHOT_RETENTION_DAYS

  // Snapshot query. Generation numbers make a slow response from an older
  // filter unable to overwrite the current one; unmount invalidates too.
  useEffect(() => {
    if (!hydrated) return
    // Bump first: with a local scan/archive the page has no use for provider
    // snapshots (balances, window percent and the account filter would be
    // wrong-source data), so no IPC is issued and any request already in
    // flight becomes stale. The state updates keep their previous identity
    // when it is already the cleared value, so repeated runs cannot loop.
    const generation = ++requestRef.current
    if (hasLocalSeries) {
      setSnapshots((prev) => (Object.keys(prev).length === 0 ? prev : {}))
      setSnapError((prev) => (prev === '' ? prev : ''))
      setSnapStatus((prev) => (prev === 'ready' ? prev : 'ready'))
      return
    }
    const keys = selectedSignature.length > 0 ? selectedSignature.split('\u0000') : []
    if (keys.length === 0) {
      setSnapshots({})
      setSnapError('')
      setSnapStatus('ready')
      return
    }
    setSnapStatus('loading')
    setSnapError('')
    window.api
      .usageGetSnapshots(keys, queryDays)
      .then((data) => {
        if (!mountedRef.current || generation !== requestRef.current) return
        setSnapshots(data)
        setSnapStatus('ready')
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || generation !== requestRef.current) return
        setSnapError(errorText(error))
        setSnapStatus('error')
      })
  }, [hydrated, hasLocalSeries, selectedSignature, queryDays, range, lastRefreshAt, reloadToken])

  const modelDaily = useMemo(() => groupModelDaily(localTrend.modelDaily), [localTrend.modelDaily])
  const consumed = useMemo(
    () => getConsumedSeries(snapshots, selectedKeys, queryDays),
    [snapshots, selectedKeys, queryDays]
  )
  const snapshotPoints = useMemo(() => snapshotFallbackPoints(consumed), [consumed])
  const observationCount = useMemo(() => snapshotObservationCount(snapshots), [snapshots])

  const source = useMemo(
    () =>
      selectTrendSource({
        scan: localTrend.dailySeries,
        models: modelDaily,
        archive: localTrend.archive ?? [],
        snapshots: snapshotPoints,
        today
      }),
    [localTrend.dailySeries, localTrend.archive, modelDaily, snapshotPoints, today]
  )

  const modelSeries = source.models
  const modelUiEnabled = source.hasModelDetail
  const activeView = modelUiEnabled ? view : 'aggregate'
  const modelIds = useMemo(() => new Set(modelSeries.map((m) => m.model)), [modelSeries])
  const activePicked = useMemo(
    () => picked.filter((model) => modelIds.has(model)),
    [picked, modelIds]
  )

  const filtered = useMemo(
    () => (modelUiEnabled ? filterByModels(source.points, modelSeries, activePicked) : source.points),
    [source, modelUiEnabled, modelSeries, activePicked]
  )
  const windowed = useMemo(() => sliceRange(filtered, range), [filtered, range])
  const buckets = useMemo(() => bucketize(windowed, today), [windowed, today])
  const totals = useMemo(() => computeTotals(buckets, mode), [buckets, mode])
  const allBuckets = useMemo(() => bucketize(source.points, today), [source.points, today])
  const allTotals = useMemo(() => computeTotals(allBuckets, mode), [allBuckets, mode])

  const rangeHasUsage = source.points.some(
    (p) => p.value > 0 || p.messages > 0 || p.input + p.output + p.cacheRead + p.cacheWrite > 0
  )
  const rangeEmpty = totals.tokens === 0 && rangeHasUsage
  const activeDays = windowed.filter(
    (p) => p.value > 0 || p.messages > 0 || p.input + p.output + p.cacheRead + p.cacheWrite > 0
  ).length

  // Split view: every model's output over the window, ranked once WITHOUT the
  // filter. The ranking decides which curves are drawn and which colour each
  // wears; recomputing it from the filtered list moved a lone pick to slot 0.
  const rankedByOutput = useMemo(() => {
    if (!modelUiEnabled) return []
    const windowSize = windowed.length
    const sumOverWindow = (values: number[]): number => {
      const start = Math.max(0, values.length - windowSize)
      let s = 0
      for (let i = start; i < values.length; i++) s += values[i] ?? 0
      return s
    }
    return modelSeries
      .map((m) => ({ m, output: sumOverWindow(m.output) }))
      .sort((a, b) => b.output - a.output)
  }, [modelSeries, modelUiEnabled, windowed.length])

  const split = useMemo(() => {
    const candidates =
      activePicked.length === 0
        ? rankedByOutput.filter((x) => x.output > 0)
        : rankedByOutput.filter((x) => activePicked.includes(x.m.model))
    return {
      models: candidates.slice(0, SPLIT_SERIES_LIMIT).map((x) => x.m),
      truncated: candidates.length > SPLIT_SERIES_LIMIT
    }
  }, [rankedByOutput, activePicked])
  const topModels = split.models

  const drawnByOutput = useMemo(
    () => rankedByOutput.filter((x) => x.output > 0).slice(0, SPLIT_SERIES_LIMIT).map((x) => x.m),
    [rankedByOutput]
  )
  const pickedInRankOrder = useMemo(
    () => modelSeries.filter((m) => activePicked.includes(m.model)).map((m) => m.model),
    [modelSeries, activePicked]
  )
  const slots = useMemo(
    () => distinctSlots(modelSlots(modelSeries, drawnByOutput), pickedInRankOrder),
    [modelSeries, drawnByOutput, pickedInRankOrder]
  )

  const windowedAll = useMemo(() => sliceRange(source.points, range), [source.points, range])
  const modelRows = useMemo(
    () =>
      buildModelRows(
        modelSeries.filter((m) => activePicked.length === 0 || activePicked.includes(m.model)),
        windowed.length,
        windowedAll.map((d) => d.activeTimeMs),
        windowedAll.map((d) => d.messages),
        slots,
        mode
      ),
    [modelSeries, activePicked, windowed.length, windowedAll, slots, mode]
  )

  const splitSeries = useMemo(() => {
    const offset = Math.max(0, source.points.length - windowed.length)
    return topModels.map((m) => ({
      // Identity stays the raw id (unique); the label is display-only and can
      // collide after truncation, so it must never key a React list.
      id: m.model,
      name: shortModelName(m.model),
      color: modelColor(slots.get(m.model) ?? 0),
      values: m.output.slice(offset, offset + windowed.length).map((v) => v ?? 0),
      active: activePicked.length === 0 || activePicked.includes(m.model)
    }))
  }, [topModels, slots, source.points.length, windowed.length, activePicked])

  const balanceSeries = useMemo(
    () => getBalanceSeries(snapshots, selectedKeys, queryDays),
    [snapshots, selectedKeys, queryDays]
  )
  const pctSeries = useMemo(
    () => getPercentSeries(snapshots, selectedKeys, queryDays),
    [snapshots, selectedKeys, queryDays]
  )
  const balanceView = useMemo(
    () =>
      range === null
        ? balanceSeries
        : balanceSeries.map((series) => ({ ...series, points: series.points.slice(-range) })),
    [balanceSeries, range]
  )
  const pctView = useMemo(
    () => (range === null ? pctSeries : pctSeries.slice(-range)),
    [pctSeries, range]
  )
  const latestBalance = useMemo(
    () =>
      balanceSeries
        .map((series) => {
          const point = [...series.points].reverse().find((p) => p.value != null)
          return point ? { currency: series.currency, value: point.value! } : null
        })
        .filter((row): row is { currency: string; value: number } => row !== null),
    [balanceSeries]
  )
  const latestPct = useMemo(() => {
    const point = [...pctSeries].reverse().find((p) => p.value != null)
    return point?.value ?? null
  }, [pctSeries])

  const isFiltered = modelUiEnabled && activePicked.length > 0

  const cumulative = useMemo(() => {
    if (modelUiEnabled) {
      const selected =
        activePicked.length > 0
          ? modelSeries.filter((m) => activePicked.includes(m.model))
          : modelSeries
      const vm = buildCumulative(
        localTrend.dailySeries,
        selected,
        displayTokens(localTrend.allTimeTotal, mode),
        mode
      )
      return activePicked.length > 0 ? { ...vm, tokens: vm.rowSum } : vm
    }
    return buildCumulative(source.points, [], allTotals.tokens, mode)
  }, [modelUiEnabled, modelSeries, activePicked, localTrend.dailySeries, localTrend.allTimeTotal, mode, source.points, allTotals.tokens])

  const showCumulative = modelUiEnabled
    ? localTrend.allTimeTotal.tokens > 0 || localTrend.allTimeTotal.credits > 0
    : snapshotUiEnabled
      ? source.points.length > 0 && (allTotals.tokens > 0 || observationCount > 0)
      : source.points.length > 0 && allTotals.tokens > 0
  const cumulativeShown = cumulative.rows.slice(0, CUMULATIVE_ROWS)
  const cumulativeRest = cumulative.rows.slice(CUMULATIVE_ROWS)
  const cumulativeRestTokens = cumulativeRest.reduce((s, r) => s + r.tokens, 0)

  const showCredits = source.kind === 'scan' && localTrend.allTimeTotal.credits > 0
  const hitRateUnavailable = source.kind !== 'scan'
  const showAccountFilter = snapshotUiEnabled

  const lastBucketPartial =
    activeView === 'aggregate' && totals.tokens > 0 && buckets[buckets.length - 1]?.partial === true

  const chartNote =
    activeView !== 'aggregate'
      ? t('usage.trends.splitKpiNote')
      : bucketWidthDays(windowed.length) > 1
        ? t('usage.trends.weeklyNote')
        : windowed.length > 0
          ? source.kind === 'scan'
            ? t('usage.trends.speedHint')
            : snapshotUiEnabled
              ? t('usage.trends.snapshotChartNote')
              : t('usage.trends.archiveChartNote')
          : ''

  const toggleModel = (model: string): void => {
    setPicked((prev) =>
      prev.includes(model) ? prev.filter((m) => m !== model) : [...prev, model]
    )
  }

  const changeMode = (next: 'all' | 'no-cache'): void => {
    if (next === mode) return
    void setSettings({ displayMode: next }).catch((error: unknown) => {
      message.error(t('usage.trends.modeSaveFailed', { message: errorText(error) }))
    })
  }

  const handleRefresh = async (): Promise<void> => {
    try {
      await useUsageStore.getState().refresh()
      setReloadToken((token) => token + 1)
      message.success(t('usage.trends.refreshed'))
    } catch (error) {
      message.error(t('usage.trends.refreshFailed', { message: errorText(error) }))
    }
  }

  const asOfText =
    lastRefreshAt !== undefined && Number.isFinite(lastRefreshAt)
      ? t('usage.trends.dataAsOf', {
          time: new Date(lastRefreshAt).toLocaleString(locale, {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          })
        })
      : t('usage.trends.neverRefreshed')

  const snapshotEmptyReason = (): string | null => {
    if (!hydrated || snapStatus === 'idle' || snapStatus === 'loading') return t('usage.trends.loading')
    if (snapStatus === 'error') return null
    if (accountOptions.length === 0) return t('usage.trends.noAccounts')
    if (observationCount === 0) return t('usage.trends.emptyAccumulating')
    if (observationCount < 2 || source.points.length < 2) return t('usage.trends.emptyOnePoint')
    if (totals.tokens === 0) return t('usage.trends.emptyRange')
    return null
  }

  const snapshotEmpty = snapshotUiEnabled && snapshotEmptyReason() !== null
  const emptyReason = snapshotEmpty ? snapshotEmptyReason() : null

  return (
    <div className="usage-trends" ref={rootRef}>
      <div className="usage-trends-head">
        <div className="usage-trends-heading">
          <div className="usage-trends-title">{t('usage.nav.trends')}</div>
          <div className="usage-trends-subtitle">{t('usage.trends.pageDesc')}</div>
          <div className="usage-trends-asof">{asOfText}</div>
        </div>
        <div className="usage-trends-actions">
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={refreshing}
            onClick={() => void handleRefresh()}
          >
            {t('usage.trends.refresh')}
          </Button>
        </div>
      </div>

      <div className="usage-trends-scroll">
        <div className="usage-trends-controls">
          <div className="usage-trends-control">
            <span className="usage-trends-control-label">{t('usage.trends.rangeLabel')}</span>
            <div className="usage-trends-seg" role="tablist" aria-label={t('usage.trends.rangeLabel')}>
              {RANGE_DAYS.map((value) => (
                <button
                  key={String(value)}
                  type="button"
                  role="tab"
                  aria-selected={range === value}
                  className={`usage-trends-seg-button${range === value ? ' is-active' : ''}`}
                  onClick={() => setRange(value)}
                >
                  {value === null
                    ? t('usage.trends.rangeAll')
                    : t('usage.trends.rangeDays', { n: value })}
                </button>
              ))}
            </div>
          </div>

          <div className="usage-trends-control">
            <span className="usage-trends-control-label">{t('usage.trends.modeLabel')}</span>
            <div className="usage-trends-seg" role="tablist" aria-label={t('usage.trends.modeLabel')}>
              {(
                [
                  ['all', t('usage.trends.modeAll')],
                  ['no-cache', t('usage.trends.modeNoCache')]
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={mode === value}
                  className={`usage-trends-seg-button${mode === value ? ' is-active' : ''}`}
                  onClick={() => changeMode(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {showAccountFilter && accountOptions.length > 0 && (
            <div className="usage-trends-control usage-trends-account">
              <span className="usage-trends-control-label">{t('usage.trends.accountFilter')}</span>
              <Select
                mode="multiple"
                allowClear
                size="small"
                className="usage-trends-account-select"
                placeholder={t('usage.trends.accountFilterAll')}
                value={accountFilter}
                onChange={(value: string[]) => setAccountFilter(value)}
                maxTagCount="responsive"
                options={accountOptions.map((option) => ({
                  value: option.key,
                  label: `${option.accountName} · ${option.providerName}`
                }))}
              />
            </div>
          )}
        </div>

        {snapStatus === 'error' && (
          <div className="usage-trends-error" role="alert">
            <span>{t('usage.trends.loadError', { message: snapError })}</span>
            <Button size="small" onClick={() => setReloadToken((token) => token + 1)}>
              {t('usage.trends.retry')}
            </Button>
          </div>
        )}

        {/* KPI row. Scan mode reports measured calls/cache/speed; provider
            snapshots report latest balance and window percent; a local archive
            reports only what it actually carries — consumption and active
            days. A figure with no source is shown unavailable, never 0. */}
        <div className="usage-trends-kpis">
          <Kpi
            title={
              source.kind === 'scan' && mode === 'no-cache'
                ? t('usage.trends.kpiTokensNoCache')
                : source.kind === 'scan'
                  ? t('usage.trends.kpiTokens')
                  : t('usage.trends.kpiConsumption')
            }
            value={formatCompactValue(totals.tokens)}
            footer={
              source.kind === 'scan' ? (
                <span>
                  {t('usage.trends.seriesCacheRead')} {formatCompactValue(totals.cacheRead)}
                  {totals.cacheWrite > 0 && (
                    <>
                      {' · '}
                      {t('usage.trends.seriesCacheWrite')} {formatCompactValue(totals.cacheWrite)}
                    </>
                  )}{' '}
                  · {t('usage.trends.seriesInput')} {formatCompactValue(totals.input)} ·{' '}
                  {t('usage.trends.seriesOutput')} {formatCompactValue(totals.output)}
                </span>
              ) : snapshotUiEnabled ? (
                <span>{t('usage.trends.snapshotUnitNote')}</span>
              ) : (
                <span>{t('usage.trends.archiveUnitNote')}</span>
              )
            }
          />
          <Kpi
            title={t('usage.trends.kpiActiveDays')}
            value={t('usage.trends.days', { n: activeDays })}
          />
          {source.kind === 'scan' ? (
            <>
              <Kpi title={t('usage.trends.kpiCalls')} value={formatCompactValue(totals.messages)} />
              <Kpi
                title={t('usage.trends.kpiHitRate')}
                value={hitRateUnavailable ? '—' : `${totals.hitRatePct.toFixed(1)}%`}
                footer={
                  hitRateUnavailable ? (
                    <span>{t('usage.trends.hitRateUnavailable')}</span>
                  ) : undefined
                }
              />
              <Kpi
                title={t('usage.trends.kpiSpeed')}
                value={
                  totals.weightedTokPerSec != null
                    ? `${totals.weightedTokPerSec.toFixed(1)} tok/s`
                    : '—'
                }
                footer={isFiltered ? <span>{t('usage.trends.estimated')}</span> : undefined}
              />
            </>
          ) : snapshotUiEnabled ? (
            <>
              <Kpi
                title={t('usage.trends.kpiBalance')}
                value={
                  latestBalance.length > 0
                    ? latestBalance.map((row) => formatBalance(row.value, row.currency)).join(' · ')
                    : '—'
                }
                footer={
                  latestBalance.length > 0 ? (
                    <span>{t('usage.trends.balanceAvailableNote')}</span>
                  ) : (
                    <span>{t('usage.trends.noBalanceData')}</span>
                  )
                }
              />
              <Kpi
                title={t('usage.trends.kpiPct')}
                value={latestPct != null ? `${latestPct}%` : '—'}
                footer={
                  latestPct != null ? undefined : <span>{t('usage.trends.noQuotaData')}</span>
                }
              />
              <Kpi title={t('usage.trends.kpiAccounts')} value={String(selectedOptions.length)} />
            </>
          ) : null}
          {showCredits && (
            <Kpi
              title={t('usage.trends.kpiCredits')}
              value={isFiltered ? '—' : formatCompactValue(totals.credits)}
              footer={
                <span>
                  {isFiltered ? t('usage.trends.creditsUnavailable') : t('usage.trends.creditsFooter')}
                </span>
              }
            />
          )}
        </div>

        {/* Model filter: only a source that really carries per-model rows. */}
        {modelUiEnabled && (
          <section className="usage-trends-card">
            <div className="usage-trends-card-head">
              <div className="usage-trends-card-title-wrap">
                <h2 className="usage-trends-card-title">{t('usage.trends.filterTitle')}</h2>
                {activePicked.length > 0 && (
                  <span className="usage-trends-card-meta">
                    {t('usage.trends.filterSelected', { n: activePicked.length })}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="usage-trends-link-button"
                onClick={() => setPicked([])}
              >
                {t('usage.trends.filterAll')}
              </button>
            </div>
            <div className="usage-trends-chips">
              {modelSeries.slice(0, FILTER_CHIP_LIMIT).map((m) => {
                const on = activePicked.includes(m.model)
                return (
                  <button
                    key={m.model}
                    type="button"
                    aria-pressed={on}
                    title={m.model}
                    onClick={() => toggleModel(m.model)}
                    className={`usage-trends-chip${on ? ' is-on' : ''}`}
                  >
                    <span
                      className="usage-chart-swatch is-square"
                      style={{ backgroundColor: modelColor(slots.get(m.model) ?? 0) }}
                      aria-hidden="true"
                    />
                    {shortModelName(m.model, 22)}
                  </button>
                )
              })}
            </div>
            {modelSeries.length > FILTER_CHIP_LIMIT && (
              <p className="usage-trends-note">
                {t('usage.trends.filterMore', {
                  n: modelSeries.length - FILTER_CHIP_LIMIT,
                  target: t('usage.trends.chartCompare')
                })}
              </p>
            )}
          </section>
        )}

        {/* Main chart and model comparison sit side by side on wide screens;
            the comparison column scrolls internally when it outgrows the chart. */}
        <div className={`usage-trends-duo${modelRows.length > 0 ? '' : ' is-solo'}`}>
          <section className="usage-trends-card">
            <div className="usage-trends-card-head">
              <h2 className="usage-trends-card-title">
                {activeView === 'aggregate'
                  ? source.kind === 'scan'
                    ? t('usage.trends.chartTrend')
                    : t('usage.trends.chartConsumption')
                  : t('usage.trends.chartSplit')}
              </h2>
              <div className="usage-trends-card-tools">
                {activeView === 'byModel' && (
                  <span className="usage-trends-card-meta">{t('usage.trends.chartSplitHint')}</span>
                )}
                {modelUiEnabled && (
                  <div
                    className="usage-trends-seg"
                    role="tablist"
                    aria-label={t('usage.trends.viewAggregate')}
                  >
                    {(
                      [
                        ['aggregate', t('usage.trends.viewAggregate')],
                        ['byModel', t('usage.trends.viewByModel')]
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        role="tab"
                        aria-selected={view === value}
                        className={`usage-trends-seg-button${view === value ? ' is-active' : ''}`}
                        onClick={() => setView(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="usage-trends-chart-body">
              {snapshotEmpty ? (
                <div className="usage-trends-empty">
                  <div className="usage-trends-empty-title">
                    {t('usage.trends.emptyTitle')}
                  </div>
                  <p className="usage-trends-empty-note">{emptyReason}</p>
                </div>
              ) : activeView === 'aggregate' ? (
                buckets.length >= 1 && totals.tokens > 0 ? (
                  <StackedBarLineChart
                    buckets={buckets}
                    dropCache={mode === 'no-cache' || source.kind !== 'scan'}
                    showOutput={source.kind === 'scan'}
                    labels={{
                      cacheRead: t('usage.trends.seriesCacheRead'),
                      cacheWrite: t('usage.trends.seriesCacheWrite'),
                      input:
                        source.kind === 'scan'
                          ? t('usage.trends.seriesInput')
                          : t('usage.trends.seriesConsumption'),
                      output: t('usage.trends.seriesOutput'),
                      speed: t('usage.trends.seriesSpeed')
                    }}
                    ariaLabel={t('usage.trends.chartTrend')}
                    keyboardHint={t('usage.trends.keyboardHint')}
                    partialSuffix={t('usage.trends.partialBucketShort')}
                  />
                ) : (
                  <p className="usage-trends-empty-note">
                    {rangeEmpty ? t('usage.trends.emptyRange') : t('usage.trends.gathering')}
                  </p>
                )
              ) : splitSeries.length > 0 ? (
                <MultiSeriesChart
                  labels={windowed.map((d) => d.label)}
                  series={splitSeries}
                  valueLabel={t('usage.trends.seriesOutput')}
                  onToggleSeries={toggleModel}
                  ariaLabel={t('usage.trends.chartSplit')}
                  keyboardHint={t('usage.trends.keyboardHint')}
                  missingLabel={t('usage.trends.unavailable')}
                />
              ) : (
                <p className="usage-trends-empty-note">
                  {rangeEmpty ? t('usage.trends.emptyRange') : t('usage.trends.gathering')}
                </p>
              )}
            </div>

            {chartNote !== '' && <p className="usage-trends-note">{chartNote}</p>}
            {activeView === 'byModel' && split.truncated && (
              <p className="usage-trends-note">
                {t('usage.trends.chartSplitTruncated', {
                  n: SPLIT_SERIES_LIMIT,
                  filtered: isFiltered ? t('usage.trends.chartSplitTruncatedFiltered') : ''
                })}
              </p>
            )}
            {lastBucketPartial && (
              <p className="usage-trends-note">{t('usage.trends.partialBucketNote')}</p>
            )}
          </section>

          {modelRows.length > 0 && (
            <div className="usage-trends-scroll-slot">
              <section className="usage-trends-card">
                <div className="usage-trends-card-head">
                  <h2 className="usage-trends-card-title">{t('usage.trends.chartCompare')}</h2>
                  <div className="usage-trends-card-tools">
                    <div
                      className="usage-trends-seg"
                      role="tablist"
                      aria-label={t('usage.trends.chartCompare')}
                    >
                      {(
                        [
                          ['tokens', t('usage.trends.kpiTokens')],
                          ['calls', t('usage.trends.seriesCalls')]
                        ] as const
                      ).map(([metric, label]) => (
                        <button
                          key={metric}
                          type="button"
                          role="tab"
                          aria-selected={compareMetric === metric}
                          className={`usage-trends-seg-button${compareMetric === metric ? ' is-active' : ''}`}
                          onClick={() => setCompareMetric(metric)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <span className="usage-trends-card-meta">{t('usage.trends.chartCompareHint')}</span>
                  </div>
                </div>
                <div className="usage-trends-chart-body">
                  <ModelCompareChart
                    rows={rankedRows(modelRows, compareMetric)}
                    barMetric={compareMetric}
                    labels={{
                      tokens: t('usage.trends.kpiTokens'),
                      calls: t('usage.trends.seriesCalls'),
                      speed: t('usage.trends.seriesSpeed'),
                      estimated: t('usage.trends.estimated'),
                      model: t('usage.trends.modelColumn'),
                      unavailable: t('usage.trends.unavailable')
                    }}
                    selected={activePicked}
                    onToggleModel={toggleModel}
                    ariaLabel={t('usage.trends.chartCompare')}
                  />
                </div>
              </section>
            </div>
          )}
        </div>

        {/* Snapshot-only series: balance per currency and window percent. */}
        {snapshotUiEnabled && balanceView.some((series) => series.points.some((p) => p.value != null)) && (
          <section className="usage-trends-card">
            <div className="usage-trends-card-head">
              <h2 className="usage-trends-card-title">{t('usage.trends.chartBalance')}</h2>
              <span className="usage-trends-card-meta">{t('usage.trends.balanceChartNote')}</span>
            </div>
            <div className="usage-trends-chart-body">
              <MultiSeriesChart
                labels={balanceView[0]!.points.map((p) => p.label)}
                series={balanceView.map((row, index) => ({
                  id: row.currency,
                  name: row.currency,
                  color: modelColor(index),
                  values: row.points.map((p) => p.value)
                }))}
                valueLabel={t('usage.trends.seriesBalance')}
                formatValue={(n) => formatCompactValue(n)}
                formatTooltip={(n) => formatAmount(n)}
                ariaLabel={t('usage.trends.chartBalance')}
                keyboardHint={t('usage.trends.keyboardHint')}
                missingLabel={t('usage.trends.unavailable')}
              />
            </div>
          </section>
        )}

        {snapshotUiEnabled && pctView.some((p) => p.value != null) && (
          <section className="usage-trends-card">
            <div className="usage-trends-card-head">
              <h2 className="usage-trends-card-title">{t('usage.trends.chartPct')}</h2>
              <span className="usage-trends-card-meta">{t('usage.trends.pctChartNote')}</span>
            </div>
            <div className="usage-trends-chart-body">
              <MultiSeriesChart
                labels={pctView.map((p) => p.label)}
                series={[
                  {
                    id: 'pct',
                    name: t('usage.trends.seriesPct'),
                    color: 'var(--ot-chart-3, #fbbf24)',
                    values: pctView.map((p) => p.value)
                  }
                ]}
                valueLabel={t('usage.trends.seriesPct')}
                axisMax={100}
                formatValue={(n) => `${Math.round(n)}%`}
                ariaLabel={t('usage.trends.chartPct')}
                keyboardHint={t('usage.trends.keyboardHint')}
                missingLabel={t('usage.trends.unavailable')}
              />
            </div>
          </section>
        )}

        {/* Credits series: a unit of its own, never folded into the token stack. */}
        {!isFiltered && totals.credits > 0 && (
          <section className="usage-trends-card">
            <div className="usage-trends-card-head">
              <h2 className="usage-trends-card-title">{t('usage.trends.chartCredits')}</h2>
              <span className="usage-trends-card-meta">{t('usage.trends.creditsChartNote')}</span>
            </div>
            <div className="usage-trends-chart-body">
              <MultiSeriesChart
                labels={buckets.map((b) => b.rangeLabel)}
                series={[
                  {
                    id: 'credits',
                    name: t('usage.trends.seriesCredits'),
                    color: CREDITS_COLOR,
                    values: buckets.map((b) => b.credits)
                  }
                ]}
                valueLabel={t('usage.trends.seriesCredits')}
                ariaLabel={t('usage.trends.chartCredits')}
                keyboardHint={t('usage.trends.keyboardHint')}
                missingLabel={t('usage.trends.unavailable')}
              />
            </div>
          </section>
        )}

        {/* Cumulative block. Scan mode is all-time; provider snapshots are
            honestly bounded by the retention window (first enabled, at most 90
            days); the local archive covers only the dates it holds. */}
        {showCumulative && (
          <section className="usage-trends-card">
            <div className="usage-trends-card-head">
              <h2 className="usage-trends-card-title">{t('usage.trends.cumulativeTitle')}</h2>
              <span className="usage-trends-card-meta">
                {snapshotUiEnabled
                  ? t('usage.trends.cumulativeSnapshotDesc')
                  : source.kind === 'archive'
                    ? t('usage.trends.cumulativeArchiveDesc')
                    : t('usage.trends.cumulativeDesc')}
              </span>
            </div>
            <dl className="usage-trends-cumulative">
              <div>
                <dt>{t('usage.trends.cumulativeTotalLabel')}</dt>
                <dd>{formatCompactValue(cumulative.tokens)}</dd>
              </div>
              <div>
                <dt>{t('usage.trends.cumulativeActiveDays')}</dt>
                <dd>{t('usage.trends.cumulativeDays', { n: cumulative.activeDays })}</dd>
              </div>
              <div>
                <dt>{t('usage.trends.cumulativeSpan')}</dt>
                <dd className="is-small">
                  {cumulative.span
                    ? `${cumulative.span.from} – ${cumulative.span.to}`
                    : '—'}
                </dd>
              </div>
            </dl>

            {cumulative.rows.length > 0 && (
              <div className="usage-trends-table-wrap">
                <div className="usage-trends-table-head">
                  <h3>{t('usage.trends.cumulativeModels')}</h3>
                  <span className="usage-trends-card-meta">
                    {t('usage.trends.cumulativeModelNote')}
                  </span>
                </div>
                <div role="table" aria-label={t('usage.trends.cumulativeModels')}>
                  <div role="row" className="usage-trends-table-row is-head">
                    <span role="columnheader" className="usage-trends-col-name">
                      {t('usage.trends.modelColumn')}
                    </span>
                    <span role="columnheader" className="usage-trends-col-value">
                      {t('usage.trends.cumulativeColTokens')}
                    </span>
                    <span role="columnheader" className="usage-trends-col-share">
                      {t('usage.trends.cumulativeColShare')}
                    </span>
                    <span role="columnheader" className="usage-trends-col-small">
                      {t('usage.trends.seriesOutput')}
                    </span>
                    <span role="columnheader" className="usage-trends-col-small">
                      {t('usage.trends.seriesCalls')}
                    </span>
                  </div>
                  {cumulativeShown.map((row) => (
                    <div role="row" key={row.model} className="usage-trends-table-row">
                      <span role="cell" className="usage-trends-col-name">
                        <span className="usage-trends-model-name">
                          <span
                            className="usage-chart-swatch is-square"
                            style={{ backgroundColor: modelColor(slots.get(row.model) ?? 0) }}
                            aria-hidden="true"
                          />
                          <span title={row.model}>{shortModelName(row.model, 28)}</span>
                        </span>
                        <span className="usage-trends-row-meta">
                          {row.sharePct > 0 ? `${row.sharePct.toFixed(1)}%` : '—'} ·{' '}
                          {t('usage.trends.seriesOutput')} {formatCompactValue(row.output)} ·{' '}
                          {t('usage.trends.seriesCalls')} {formatCompactValue(row.messages)}
                        </span>
                      </span>
                      <span role="cell" className="usage-trends-col-value">
                        {formatCompactValue(row.tokens)}
                      </span>
                      <span role="cell" className="usage-trends-col-share">
                        <span className="usage-trends-share-track">
                          <span
                            className="usage-trends-share-fill"
                            style={{
                              width: `${row.sharePct}%`,
                              backgroundColor: modelColor(slots.get(row.model) ?? 0)
                            }}
                          />
                        </span>
                        <span className="usage-trends-share-text">
                          {row.sharePct > 0 ? `${row.sharePct.toFixed(1)}%` : '—'}
                        </span>
                      </span>
                      <span role="cell" className="usage-trends-col-small">
                        {formatCompactValue(row.output)}
                      </span>
                      <span role="cell" className="usage-trends-col-small">
                        {formatCompactValue(row.messages)}
                      </span>
                    </div>
                  ))}
                  {cumulativeRest.length > 0 && (
                    <div role="row" className="usage-trends-table-row">
                      <span role="cell" className="usage-trends-col-name">
                        {t('usage.trends.cumulativeMoreModels', { n: cumulativeRest.length })}
                      </span>
                      <span role="cell" className="usage-trends-col-value">
                        {formatCompactValue(cumulativeRestTokens)}
                      </span>
                      <span role="cell" className="usage-trends-col-share" aria-hidden="true" />
                      <span role="cell" className="usage-trends-col-small" aria-hidden="true" />
                      <span role="cell" className="usage-trends-col-small" aria-hidden="true" />
                    </div>
                  )}
                  <div role="row" className="usage-trends-table-row is-total">
                    <span role="cell" className="usage-trends-col-name">
                      {t('usage.trends.cumulativeSum')}
                    </span>
                    <span role="cell" className="usage-trends-col-value">
                      {formatCompactValue(cumulative.rowSum)}
                    </span>
                    <span role="cell" className="usage-trends-col-share" aria-hidden="true" />
                    <span role="cell" className="usage-trends-col-small" aria-hidden="true" />
                    <span role="cell" className="usage-trends-col-small" aria-hidden="true" />
                  </div>
                </div>
              </div>
            )}

            {snapshotUiEnabled && (
              <p className="usage-trends-note">{t('usage.trends.cumulativeSnapshotNote')}</p>
            )}
            {source.kind === 'archive' && (
              <p className="usage-trends-note">{t('usage.trends.cumulativeArchiveNote')}</p>
            )}
          </section>
        )}
      </div>
    </div>
  )
}

function Kpi({
  title,
  value,
  footer
}: {
  title: string
  value: string
  footer?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="usage-trends-kpi">
      <div className="usage-trends-kpi-title">{title}</div>
      <div className="usage-trends-kpi-value">{value}</div>
      {footer && <div className="usage-trends-kpi-footer">{footer}</div>}
    </div>
  )
}

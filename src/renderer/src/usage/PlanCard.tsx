import { Button, Progress, Tag, Tooltip } from 'antd'
import { ArrowDownOutlined, ArrowUpOutlined } from '@ant-design/icons'

import { t } from '@shared/i18n'
import {
  currencySymbol,
  formatAmount,
  formatCompactNumber,
  formatCountdown,
  formatExpiry,
  type PlanBalance,
  type PlanCard,
  type PlanCountdown,
  type PlanExpiry,
  type PlanWindow
} from './plansViewModel'
import { ProviderMark } from './logos'

interface PlanCardProps {
  card: PlanCard
  now: number
  /** BCP 47 locale for the absolute expiry date (follows the app language). */
  locale: string
  orderIndex: number
  orderTotal: number
  ordering: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  onMove: (delta: -1 | 1) => void
}

function countdownText(countdown: PlanCountdown): string {
  switch (countdown.kind) {
    case 'none':
      return ''
    case 'resetting':
      return t('usage.plans.countdownResetting')
    case 'withinMinute':
      return t('usage.plans.countdownWithin1Min')
    case 'minutes':
      return t('usage.plans.countdownMinutes', { n: countdown.minutes })
    case 'hoursMinutes':
      return t('usage.plans.countdownHoursMinutes', {
        h: countdown.hours,
        m: countdown.minutes
      })
    case 'daysHours':
      return t('usage.plans.countdownDaysHours', {
        d: countdown.days,
        h: countdown.hours
      })
  }
}

function expiryText(expiry: PlanExpiry): string {
  switch (expiry.kind) {
    case 'none':
      return ''
    case 'inDays':
      return t('usage.plans.expiresInDays', { n: expiry.days })
    case 'today':
      return t('usage.plans.expiresToday')
    case 'overdue':
      return t('usage.plans.expiresOverdueDays', { n: expiry.days })
  }
}

function formatAbsoluteDate(epochMs: number, locale: string): string {
  const date = new Date(epochMs)
  if (!Number.isFinite(date.getTime())) return ''
  return date.toLocaleDateString(locale, { year: 'numeric', month: '2-digit', day: '2-digit' })
}

function windowTone(pct: number): 'normal' | 'warning' | 'danger' {
  if (pct >= 100) return 'danger'
  if (pct >= 70) return 'warning'
  return 'normal'
}

function PlanWindowRow({ window: win, now }: { window: PlanWindow; now: number }): React.JSX.Element {
  const tone = win.unlimited ? 'unlimited' : windowTone(win.pct)
  const countdown = countdownText(formatCountdown(win.resetsAt, now))
  return (
    <div className="usage-plan-window">
      <div className="usage-plan-window-head">
        <span className="usage-plan-window-label" title={win.label}>
          {win.label}
        </span>
        {win.unlimited ? (
          <span className="usage-plan-window-pct is-unlimited">{t('usage.metric.unlimited')}</span>
        ) : (
          <span className={`usage-plan-window-pct is-${tone}`}>{`${Math.round(win.pct)}%`}</span>
        )}
      </div>
      <Progress
        className={`usage-plan-progress is-${tone}`}
        percent={win.unlimited ? 100 : Math.min(100, Math.max(0, win.pct))}
        showInfo={false}
        size="small"
      />
      {win.used !== null && win.total !== null && (
        <div className="usage-plan-window-meta">
          {t('usage.plans.usedOfTotal', {
            used: formatCompactNumber(win.used),
            total: formatCompactNumber(win.total)
          })}
        </div>
      )}
      {countdown.length > 0 && <div className="usage-plan-window-reset">{countdown}</div>}
    </div>
  )
}

function statusBadge(card: PlanCard): { text: string; tone: 'ok' | 'warn' | 'danger' | 'idle' } {
  if (card.status === 'error') {
    return { text: t('usage.accounts.result.error'), tone: 'danger' }
  }
  if (card.status === 'loading') {
    return { text: t('usage.accounts.result.loading'), tone: 'idle' }
  }
  if (card.status === 'unconfigured') {
    return { text: t('usage.accounts.result.unconfigured'), tone: 'warn' }
  }
  if (card.status === 'idle') {
    return { text: t('usage.accounts.result.idle'), tone: 'idle' }
  }
  if (card.attention) return { text: t('usage.plans.attention'), tone: 'warn' }
  return { text: t('usage.accounts.result.ok'), tone: 'ok' }
}

function PlanBalanceBlock({
  balance,
  centered
}: {
  balance: PlanBalance
  centered: boolean
}): React.JSX.Element {
  return (
    <div className={`usage-plan-balance${centered ? ' is-centered' : ''}`}>
      <div className="usage-plan-row-label">
        {t('usage.provider.balanceLabel', {
          currency: balance.currency === 'credits' ? t('usage.provider.creditsUnit') : balance.currency
        })}
      </div>
      <div className="usage-plan-balance-amount">
        {`${currencySymbol(balance.currency)}${formatAmount(balance.amount)}`}
      </div>
      {balance.details.length > 0 && (
        <div className="usage-plan-balance-details">
          {balance.details.map((detail, index) => (
            <div className="usage-plan-balance-row" key={`${detail.label}-${index}`}>
              <span className="usage-plan-row-label" title={detail.label}>
                {detail.label}
              </span>
              <span className="usage-plan-balance-value">{formatAmount(detail.value)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * One plan card: status head, usage windows, expiry, balance, and the keyboard
 * move buttons that mirror the drag gesture. Colours come from usage.css.
 */
export function PlanCardView({
  card,
  now,
  locale,
  orderIndex,
  orderTotal,
  ordering,
  canMoveUp,
  canMoveDown,
  onMove
}: PlanCardProps): React.JSX.Element {
  const badge = statusBadge(card)
  const balanceOnly = card.windows.length === 0 && card.balance !== null
  const absoluteExpiry =
    card.expiresAt !== null && card.expiresAt !== undefined
      ? formatAbsoluteDate(card.expiresAt, locale)
      : ''
  const expiry = card.expiresAt !== null && card.expiresAt !== undefined
    ? formatExpiry(card.expiresAt, now)
    : { kind: 'none' as const }
  const relativeExpiry = expiryText(expiry)
  const expiryTone = expiry.kind === 'none' ? 'foreground' : expiry.tone
  const statusNote =
    card.status === 'loading'
      ? t('usage.accounts.result.loading')
      : card.status === 'idle'
        ? t('usage.accounts.result.idle')
        : card.status === 'unconfigured'
          ? t('usage.accounts.result.unconfigured')
          : t('usage.accounts.result.error')

  return (
    <article className="usage-plan-card">
      <header className="usage-plan-card-head">
        <ProviderMark
          slug={card.providerLogo}
          name={card.providerName}
          size={30}
          className="usage-plan-avatar"
        />
        <div className="usage-plan-identity">
          <div className="usage-plan-account" title={card.accountName}>
            {card.accountName}
          </div>
          <div className="usage-plan-provider" title={card.providerName}>
            {card.providerName}
          </div>
        </div>
        <Tooltip title={card.error}>
          <Tag className={`usage-plan-tag is-${badge.tone}`} bordered={false}>
            {badge.text}
          </Tag>
        </Tooltip>
      </header>

      {balanceOnly && card.taglineKey !== undefined && (
        <p className="usage-plan-tagline">{t(card.taglineKey)}</p>
      )}

      {card.windows.length > 0 && (
        <div className="usage-plan-windows">
          {card.windows.map((window) => (
            <PlanWindowRow key={window.id} window={window} now={now} />
          ))}
        </div>
      )}

      {relativeExpiry.length > 0 && (
        <div className="usage-plan-expiry">
          <span className="usage-plan-row-label">{t('usage.provider.planExpiry')}</span>
          <span className={`usage-plan-expiry-value is-${expiryTone}`}>
            {absoluteExpiry.length > 0 ? `${absoluteExpiry} · ${relativeExpiry}` : relativeExpiry}
          </span>
        </div>
      )}

      {card.balance !== null && (
        <PlanBalanceBlock balance={card.balance} centered={balanceOnly} />
      )}

      {card.status === 'ok' &&
        card.windows.length === 0 &&
        card.balance === null &&
        relativeExpiry.length === 0 && (
          <p className="usage-plan-note">{t('usage.plans.noMetrics')}</p>
        )}

      {card.status !== 'ok' && (
        <p className={`usage-plan-note is-${card.status}`} title={card.error}>
          {card.status === 'error' ? card.error ?? statusNote : statusNote}
        </p>
      )}

      <footer className="usage-plan-card-foot">
        <span className="usage-plan-order">{`${orderIndex + 1} / ${orderTotal}`}</span>
        <div className="usage-plan-move">
          <Tooltip title={t('usage.plans.moveUp')}>
            <Button
              size="small"
              type="text"
              icon={<ArrowUpOutlined />}
              aria-label={t('usage.plans.moveUp')}
              disabled={ordering || !canMoveUp}
              onClick={() => onMove(-1)}
            />
          </Tooltip>
          <Tooltip title={t('usage.plans.moveDown')}>
            <Button
              size="small"
              type="text"
              icon={<ArrowDownOutlined />}
              aria-label={t('usage.plans.moveDown')}
              disabled={ordering || !canMoveDown}
              onClick={() => onMove(1)}
            />
          </Tooltip>
        </div>
      </footer>
    </article>
  )
}

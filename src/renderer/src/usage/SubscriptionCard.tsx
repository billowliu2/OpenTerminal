import { Button, Progress, Tag, Tooltip } from 'antd'
import { ArrowDownOutlined, ArrowUpOutlined, ReloadOutlined } from '@ant-design/icons'

import { t } from '@shared/i18n'
import { isManualCredentialCard, subscriptionCardName } from '@shared/usage/subscriptionCards'
import {
  formatAmount,
  formatCountdown,
  formatExpiry,
  type PlanCountdown,
  type PlanExpiry
} from './plansViewModel'
import {
  SUBSCRIPTION_ATTENTION_EXHAUSTED_PCT,
  SUBSCRIPTION_ATTENTION_PCT,
  subscriptionBalanceLabel,
  subscriptionCardStatus,
  subscriptionDetailLabel,
  subscriptionReasonLabel,
  subscriptionWindowLabel,
  type SubscriptionCardViewLike,
  type SubscriptionBalanceLike,
  type SubscriptionWindowLike
} from './subscriptionsViewModel'
import type { SubscriptionFailure } from './subscriptionsStore'

interface SubscriptionCardProps {
  cardKey: string
  /** Canonical view of the last good reading; null when there is none. */
  view: SubscriptionCardViewLike | null
  /** Epoch ms of the snapshot entry that produced `view`. */
  snapshotAt: number | null
  /** Most recent failed probe, if any (shown beside older figures). */
  failure: SubscriptionFailure | null
  probing: boolean
  now: number
  /** BCP 47 locale for absolute dates. */
  locale: string
  /** Whether the stored settings hold a pasted credential for this card. */
  credentialConfigured: boolean
  orderIndex: number
  orderTotal: number
  ordering: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  onMove: (delta: -1 | 1) => void
  onProbe: () => void
  /** Opens the manage drawer scrolled to this card's credential block. */
  onConfigure: () => void
}

function initialOf(name: string): string {
  const trimmed = name.trim()
  return trimmed.length > 0 ? trimmed[0].toUpperCase() : '?'
}

// `locale` is already a BCP 47 tag (PlansView maps the app language once).
function formatAbsoluteDate(epochMs: number, locale: string): string {
  const date = new Date(epochMs)
  if (!Number.isFinite(date.getTime())) return ''
  return date.toLocaleDateString(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  })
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

function statusTone(status: ReturnType<typeof subscriptionCardStatus>['status']): {
  text: string
  tone: 'ok' | 'warn' | 'danger' | 'idle'
} {
  switch (status) {
    case 'ok':
      return { text: t('usage.subscriptions.status.ok'), tone: 'ok' }
    case 'warning':
      return { text: t('usage.subscriptions.status.warning'), tone: 'warn' }
    case 'danger':
      return { text: t('usage.subscriptions.status.danger'), tone: 'danger' }
    case 'probing':
      return { text: t('usage.subscriptions.status.probing'), tone: 'idle' }
    default:
      return { text: t('usage.subscriptions.status.unavailable'), tone: 'idle' }
  }
}

/** Diagnostic text: a known slug is translated, anything else is shown as-is. */
function detailText(detail: string): string {
  const label = subscriptionDetailLabel(detail)
  return label === null ? detail : t(label.key, label.vars)
}

function windowTone(window: SubscriptionWindowLike): 'normal' | 'warning' | 'danger' {
  if (window.remaining === true) {
    if (window.percent <= 0) return 'danger'
    if (window.percent <= SUBSCRIPTION_ATTENTION_EXHAUSTED_PCT) return 'warning'
    return 'normal'
  }
  if (window.percent >= 100) return 'danger'
  if (window.percent >= SUBSCRIPTION_ATTENTION_PCT) return 'warning'
  return 'normal'
}

function WindowRow({ window: win, now }: { window: SubscriptionWindowLike; now: number }): React.JSX.Element {
  const label = subscriptionWindowLabel(win)
  const tone = windowTone(win)
  const pct = Math.round(Number.isFinite(win.percent) ? win.percent : 0)
  const remaining = win.remaining === true
  const countdown = countdownText(formatCountdown(win.resetsAt, now))
  return (
    <div className="usage-subscription-window">
      <div className="usage-subscription-window-head">
        <span className="usage-subscription-window-label" title={t(label.key, label.vars)}>
          {t(label.key, label.vars)}
        </span>
        <span className={`usage-subscription-window-pct is-${tone}`}>
          {remaining
            ? t('usage.subscriptions.page.remainingPct', { pct })
            : t('usage.subscriptions.page.usedPct', { pct })}
        </span>
      </div>
      <Progress
        className={`usage-subscription-progress is-${tone}${remaining ? ' is-remaining' : ''}`}
        percent={Math.min(100, Math.max(0, pct))}
        showInfo={false}
        size="small"
      />
      {countdown.length > 0 && <div className="usage-subscription-window-reset">{countdown}</div>}
    </div>
  )
}

function balanceValue(balance: SubscriptionBalanceLike): string {
  if (balance.unlimited === true) return t('usage.subscriptions.page.unlimited')
  if (balance.amount === null || !Number.isFinite(balance.amount)) return '—'
  if (balance.kind === 'spend-limit') return `${Math.round(balance.amount)}%`
  const amount = formatAmount(balance.amount)
  const currency = typeof balance.currency === 'string' ? balance.currency.trim().toUpperCase() : ''
  if (currency.length === 0) return amount
  return `${currency} ${amount}`
}

function BalanceRow({ balance }: { balance: SubscriptionBalanceLike }): React.JSX.Element {
  return (
    <div className="usage-subscription-balance-row">
      <span className="usage-subscription-row-label">{t(subscriptionBalanceLabel(balance))}</span>
      <span className="usage-subscription-balance-value">
        {balanceValue(balance)}
        {balance.reached === true && (
          <Tag className="usage-subscription-flag is-danger" variant="filled">
            {t('usage.subscriptions.page.reached')}
          </Tag>
        )}
      </span>
    </div>
  )
}

/**
 * One official subscription card (P7b).
 *
 * Data comes from the canonical `SubscriptionCardView`, so every vendor shape
 * (windows, balances, banked resets, expiry, Windsurf's stale cache, a removed
 * Antigravity client) paints through the same markup. A card with no reading
 * shows the honest reason — never a 0% — and a manual-credential card with
 * nothing stored offers the drawer shortcut instead.
 */
export function SubscriptionCardView({
  cardKey,
  view,
  snapshotAt,
  failure,
  probing,
  now,
  locale,
  credentialConfigured,
  orderIndex,
  orderTotal,
  ordering,
  canMoveUp,
  canMoveDown,
  onMove,
  onProbe,
  onConfigure
}: SubscriptionCardProps): React.JSX.Element {
  const name = subscriptionCardName(cardKey)
  const status = subscriptionCardStatus(view, snapshotAt, probing, now)
  const badge = statusTone(status.status)
  const manual = isManualCredentialCard(cardKey)
  const missingCredential = manual && !credentialConfigured
  const available = view?.available === true
  const reason = subscriptionReasonLabel(view?.reason ?? failure?.reason ?? null)
  const staleAsOf =
    snapshotAt !== null && Number.isFinite(snapshotAt) ? formatAbsoluteDate(snapshotAt, locale) : ''
  const expiry =
    view?.expiresAt !== null && view?.expiresAt !== undefined ? formatExpiry(view.expiresAt, now) : { kind: 'none' as const }
  const expiryLabel = expiryText(expiry)
  const expired = expiry.kind === 'overdue'
  const resetCreditsExpiry =
    view?.resetCredits?.expiresAt != null ? formatAbsoluteDate(view.resetCredits.expiresAt, locale) : ''

  return (
    <article className="usage-subscription-card">
      <header className="usage-subscription-card-head">
        <span className="usage-avatar usage-subscription-avatar" aria-hidden>
          {initialOf(name)}
        </span>
        <div className="usage-subscription-identity">
          <div className="usage-subscription-name" title={name}>
            {name}
          </div>
          {view?.plan != null && view.plan.trim().length > 0 && (
            <div className="usage-subscription-plan">{view.plan}</div>
          )}
        </div>
        <Tag className={`usage-subscription-tag is-${badge.tone}`} variant="filled">
          {badge.text}
        </Tag>
        <Tooltip title={t('usage.subscriptions.page.probe')}>
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined />}
            aria-label={t('usage.subscriptions.page.probe', { name })}
            loading={probing}
            onClick={onProbe}
          />
        </Tooltip>
      </header>

      {available && view && view.windows.length > 0 && (
        <div className="usage-subscription-windows">
          {view.windows.map((win) => (
            <WindowRow key={win.id} window={win} now={now} />
          ))}
        </div>
      )}

      {available && view && view.balances.length > 0 && (
        <div className="usage-subscription-balances">
          {view.balances.map((balance) => (
            <BalanceRow key={balance.id} balance={balance} />
          ))}
        </div>
      )}

      {available && view?.resetCredits != null && (
        <div className="usage-subscription-extra">
          {t('usage.subscriptions.page.resetCredits', { count: view.resetCredits.count })}
          {resetCreditsExpiry.length > 0 && (
            <span className="usage-subscription-extra-muted">
              {' · '}
              {t('usage.subscriptions.page.resetCreditsExpiry', { date: resetCreditsExpiry })}
            </span>
          )}
        </div>
      )}

      {expiryLabel.length > 0 && (
        <div className={`usage-subscription-extra is-${expiry.kind === 'overdue' ? 'danger' : 'muted'}`}>
          {expired
            ? t('usage.subscriptions.page.expired')
            : t('usage.subscriptions.page.expiresAt', { date: expiryLabel })}
        </div>
      )}

      {available && view?.stale === true && (
        <p className="usage-subscription-note">{t('usage.subscriptions.page.windsurfStale')}</p>
      )}

      {view?.installed === false && (
        <p className="usage-subscription-note">{t('usage.subscriptions.page.installedNo')}</p>
      )}

      {!available && (
        <div className="usage-subscription-unavailable">
          <p className={`usage-subscription-note${missingCredential ? ' is-warning' : ' is-error'}`}>
            {missingCredential
              ? t('usage.subscriptions.page.credentialNeeded')
              : t('usage.subscriptions.page.lastProbeFailed', { reason: t(reason.key, reason.vars) })}
          </p>
          {missingCredential && (
            <Button size="small" onClick={onConfigure}>
              {t('usage.subscriptions.page.configure')}
            </Button>
          )}
          {!missingCredential && view?.detail != null && view.detail.trim().length > 0 && (
            <p className="usage-subscription-note is-muted">
              {t('usage.subscriptions.page.detail', { detail: detailText(view.detail) })}
            </p>
          )}
        </div>
      )}

      {available && failure !== null && (
        <p className="usage-subscription-note is-warning" title={failure.detail ?? undefined}>
          {t('usage.subscriptions.page.lastProbeFailed', {
            reason: t(subscriptionReasonLabel(failure.reason).key, subscriptionReasonLabel(failure.reason).vars)
          })}
        </p>
      )}

      {available && status.stale && (
        <p className="usage-subscription-note is-warning">
          {staleAsOf.length > 0
            ? t('usage.subscriptions.page.staleNotice', { time: staleAsOf })
            : t('usage.subscriptions.page.noReading')}
        </p>
      )}

      {available &&
        view !== null &&
        view.windows.length === 0 &&
        view.balances.length === 0 &&
        view.resetCredits === null &&
        view.expiresAt === null && (
          <p className="usage-subscription-note is-muted">{t('usage.subscriptions.page.noReading')}</p>
        )}

      <footer className="usage-subscription-card-foot">
        <span className="usage-subscription-order">{`${orderIndex + 1} / ${orderTotal}`}</span>
        <div className="usage-subscription-move">
          <Tooltip title={t('usage.subscriptions.page.moveUp')}>
            <Button
              size="small"
              type="text"
              icon={<ArrowUpOutlined />}
              aria-label={t('usage.subscriptions.page.moveUp', { name })}
              disabled={ordering || !canMoveUp}
              onClick={() => onMove(-1)}
            />
          </Tooltip>
          <Tooltip title={t('usage.subscriptions.page.moveDown')}>
            <Button
              size="small"
              type="text"
              icon={<ArrowDownOutlined />}
              aria-label={t('usage.subscriptions.page.moveDown', { name })}
              disabled={ordering || !canMoveDown}
              onClick={() => onMove(1)}
            />
          </Tooltip>
        </div>
      </footer>
    </article>
  )
}

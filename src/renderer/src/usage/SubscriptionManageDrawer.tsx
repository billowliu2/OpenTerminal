import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Drawer, Input, Popconfirm, Switch, Tag, Tooltip } from 'antd'

import { t } from '@shared/i18n'
import {
  SUBSCRIPTION_CARDS,
  isManualCredentialCard,
  type SubscriptionCardDef,
  type SubscriptionCardGroup
} from '@shared/usage/subscriptionCards'
import { manualCredentialKind, subscriptionReasonLabel } from './subscriptionsViewModel'
import { useSubscriptionStore } from './subscriptionsStore'

interface SubscriptionManageDrawerProps {
  open: boolean
  onClose: () => void
  /** Card key to scroll to (the card's "set up now" shortcut). */
  focusKey: string | null
}

const GROUPS: SubscriptionCardGroup[] = ['plan', 'console', 'local']

const GROUP_KEYS: Record<SubscriptionCardGroup, string> = {
  plan: 'usage.subscriptions.drawer.group.plan',
  console: 'usage.subscriptions.drawer.group.console',
  local: 'usage.subscriptions.drawer.group.local'
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

/**
 * Credential editor for one manual card (`opendesign` cookie, or a pasted
 * "copy as cURL" command for the three Alibaba/Qwen cards).
 *
 * The text lives only in this component's state and in the IPC payload: the
 * public settings carry a boolean, so nothing here can echo a stored value.
 */
function CredentialBlock({ card }: { card: SubscriptionCardDef }): React.JSX.Element {
  const { message } = App.useApp()
  const configured = useSubscriptionStore(
    (s) => isManualCredentialCard(card.key) && s.settings.credentials[card.key] === true
  )
  const saveCredential = useSubscriptionStore((s) => s.saveCredential)
  const clearCredential = useSubscriptionStore((s) => s.clearCredential)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [error, setError] = useState('')

  const kind = manualCredentialKind(card.key) ?? 'cookie'
  const hintKey =
    kind === 'cookie'
      ? 'usage.subscriptions.drawer.credentialHintCookie'
      : 'usage.subscriptions.drawer.credentialHintCurl'
  const placeholderKey =
    kind === 'cookie'
      ? 'usage.subscriptions.drawer.credentialPlaceholderCookie'
      : 'usage.subscriptions.drawer.credentialPlaceholderCurl'

  const save = async (): Promise<void> => {
    if (draft.trim().length === 0) {
      setError(t('usage.subscriptions.drawer.credentialEmpty'))
      return
    }
    setSaving(true)
    setError('')
    try {
      const result = await saveCredential(card.key, draft)
      if (result.ok) {
        setDraft('')
        message.success(t('usage.subscriptions.drawer.credentialSaved'))
      } else {
        const label = subscriptionReasonLabel(result.reason)
        setError(t('usage.subscriptions.drawer.credentialSaveFailed', { reason: t(label.key, label.vars) }))
      }
    } catch (err) {
      setError(t('usage.subscriptions.drawer.credentialSaveFailed', { reason: errorText(err) }))
    } finally {
      setSaving(false)
    }
  }

  const clear = async (): Promise<void> => {
    setClearing(true)
    setError('')
    try {
      await clearCredential(card.key)
      setDraft('')
      message.success(t('usage.subscriptions.drawer.credentialCleared'))
    } catch (err) {
      setError(t('usage.subscriptions.drawer.credentialClearFailed', { message: errorText(err) }))
    } finally {
      setClearing(false)
    }
  }

  return (
    <div className="usage-subscriptions-credential">
      <div className="usage-subscriptions-credential-head">
        <span className="usage-subscriptions-credential-title">
          {t('usage.subscriptions.drawer.credentialTitle')}
        </span>
        <Tag
          className={`usage-subscription-tag is-${configured ? 'ok' : 'idle'}`}
          variant="filled"
        >
          {configured
            ? t('usage.subscriptions.drawer.credentialConfigured')
            : t('usage.subscriptions.drawer.credentialMissing')}
        </Tag>
      </div>
      <p className="usage-subscriptions-credential-hint">{t(hintKey)}</p>
      <Input.TextArea
        className="usage-subscriptions-credential-input"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        placeholder={t(placeholderKey)}
        autoSize={{ minRows: 2, maxRows: 6 }}
        spellCheck={false}
        aria-label={t(placeholderKey)}
      />
      {error.length > 0 && (
        <Alert className="usage-subscriptions-credential-error" type="error" showIcon message={error} />
      )}
      <div className="usage-subscriptions-credential-actions">
        <Button size="small" type="primary" loading={saving} onClick={() => void save()}>
          {t('usage.subscriptions.drawer.credentialSave')}
        </Button>
        <Popconfirm
          title={t('usage.subscriptions.drawer.credentialClearTitle')}
          description={t('usage.subscriptions.drawer.credentialClearDesc')}
          okText={t('usage.subscriptions.drawer.credentialClear')}
          cancelText={t('common.cancel')}
          disabled={!configured}
          onConfirm={() => void clear()}
        >
          <Button size="small" danger disabled={!configured} loading={clearing}>
            {t('usage.subscriptions.drawer.credentialClear')}
          </Button>
        </Popconfirm>
      </div>
    </div>
  )
}

/**
 * Manage drawer (P7b): every card grouped by where its data comes from, with
 * an enable switch, and the pasted-credential editor for the four manual cards.
 * The list is a scrolling drawer, not a popover: 25 rows plus editors do not
 * fit a viewport-safe panel.
 */
export function SubscriptionManageDrawer({
  open,
  onClose,
  focusKey
}: SubscriptionManageDrawerProps): React.JSX.Element {
  const settings = useSubscriptionStore((s) => s.settings)
  const setEnabled = useSubscriptionStore((s) => s.setEnabled)
  const [query, setQuery] = useState('')
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState('')
  const focusRef = useRef<HTMLDivElement>(null)

  // A shortcut from a card opens the drawer aimed at that card; the reset on
  // close keeps the next plain open at the top of the list.
  useEffect(() => {
    if (!open) {
      setQuery('')
      setError('')
      return
    }
    if (focusKey === null) return
    const timer = window.setTimeout(() => {
      focusRef.current?.scrollIntoView({ block: 'center' })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [open, focusKey])

  const enabled = useMemo(() => new Set(settings.enabled), [settings.enabled])
  const filter = query.trim().toLowerCase()
  const matches = (card: SubscriptionCardDef): boolean =>
    filter === '' ||
    card.name.toLowerCase().includes(filter) ||
    card.key.toLowerCase().includes(filter)

  const enabledCount = SUBSCRIPTION_CARDS.filter((card) => enabled.has(card.key)).length
  const matchCount = SUBSCRIPTION_CARDS.filter(matches).length

  const toggle = async (card: SubscriptionCardDef, on: boolean): Promise<void> => {
    setBusyKey(card.key)
    setError('')
    try {
      await setEnabled(card.key, on)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      size={360}
      title={t('usage.subscriptions.drawer.title')}
      className="usage-subscriptions-drawer"
      destroyOnHidden
    >
      <div className="usage-subscriptions-drawer-head">
        <span className="usage-subscriptions-drawer-count">
          {t('usage.subscriptions.page.enabledCount', {
            enabled: enabledCount,
            total: SUBSCRIPTION_CARDS.length
          })}
        </span>
        <Input
          size="small"
          allowClear
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('usage.subscriptions.drawer.search')}
          aria-label={t('usage.subscriptions.drawer.search')}
        />
        {error.length > 0 && <Alert type="error" showIcon message={error} />}
      </div>

      <div className="usage-subscriptions-drawer-body">
        {GROUPS.map((group) => {
          const cards = SUBSCRIPTION_CARDS.filter((card) => card.group === group && matches(card))
          if (cards.length === 0) return null
          return (
            <section className="usage-subscriptions-drawer-group" key={group}>
              <div className="usage-subscriptions-drawer-group-title">{t(GROUP_KEYS[group])}</div>
              {cards.map((card) => {
                const manual = isManualCredentialCard(card.key)
                const configured =
                  isManualCredentialCard(card.key) && settings.credentials[card.key] === true
                return (
                  <div
                    className="usage-subscriptions-drawer-row"
                    key={card.key}
                    ref={focusKey === card.key ? focusRef : undefined}
                  >
                    <div className="usage-subscriptions-drawer-row-head">
                      <div className="usage-subscriptions-drawer-row-text">
                        <span className="usage-subscriptions-drawer-row-name" title={card.name}>
                          {card.name}
                        </span>
                        {card.experimental === true && (
                          <Tag className="usage-subscriptions-experimental" variant="filled">
                            {t('usage.subscriptions.drawer.experimental')}
                          </Tag>
                        )}
                        {manual && (
                          <Tag
                            className={`usage-subscription-tag is-${configured ? 'ok' : 'idle'}`}
                            variant="filled"
                          >
                            {configured
                              ? t('usage.subscriptions.drawer.credentialConfigured')
                              : t('usage.subscriptions.drawer.credentialMissing')}
                          </Tag>
                        )}
                      </div>
                      <Tooltip title={t('usage.subscriptions.drawer.enableCard', { name: card.name })}>
                        <Switch
                          size="small"
                          checked={enabled.has(card.key)}
                          loading={busyKey === card.key}
                          aria-label={t('usage.subscriptions.drawer.enableCard', { name: card.name })}
                          onChange={(value) => void toggle(card, value)}
                        />
                      </Tooltip>
                    </div>
                    {card.source !== undefined && card.source.length > 0 && (
                      <div className="usage-subscriptions-drawer-row-source">
                        {t('usage.subscriptions.drawer.source', { source: card.source })}
                      </div>
                    )}
                    {manual && <CredentialBlock card={card} />}
                  </div>
                )
              })}
            </section>
          )
        })}
        {matchCount === 0 && (
          <p className="usage-subscriptions-drawer-empty">{t('usage.subscriptions.drawer.filterEmpty')}</p>
        )}
        <p className="usage-subscriptions-drawer-note">{t('usage.subscriptions.drawer.unsavedHint')}</p>
      </div>
    </Drawer>
  )
}

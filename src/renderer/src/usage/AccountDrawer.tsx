import { useEffect, useState } from 'react'
import { Alert, App, Button, Drawer, Input, Select, Switch, Tooltip } from 'antd'

import { t } from '@shared/i18n'
import type {
  UsageAccount,
  UsageCurrencyOverride,
  UsageProviderMeta,
  UsageResult
} from '@shared/usage'
import { formatResultSummary, type MetricSummary } from './accountsViewModel'
import { ProviderMark } from './logos'
import { useUsageStore } from './usageStore'

interface AccountDrawerProps {
  open: boolean
  /** null = create a new account */
  account: UsageAccount | null
  providers: UsageProviderMeta[]
  /** provider preselected from the "add account" dropdown */
  initialProviderId: string | null
  onClose: () => void
}

interface FormFields {
  providerId: string
  label: string
  regionId: string
  /** Self-hosted gateway root; only meaningful when the provider requires it. */
  baseUrl: string
  /** Gateway user id (NewAPI's New-Api-User header); not a secret. */
  userId: string
  /** '' = follow the site currency; only NewAPI/OneAPI shows this select. */
  currency: '' | UsageCurrencyOverride
  enabled: boolean
  apiKey: string
}

const EMPTY_FIELDS: FormFields = {
  providerId: '',
  label: '',
  regionId: '',
  baseUrl: '',
  userId: '',
  currency: '',
  enabled: true,
  apiKey: ''
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

function sameFields(a: FormFields, b: FormFields): boolean {
  return (
    a.providerId === b.providerId &&
    a.label === b.label &&
    a.regionId === b.regionId &&
    a.baseUrl === b.baseUrl &&
    a.userId === b.userId &&
    a.currency === b.currency &&
    a.enabled === b.enabled &&
    a.apiKey === b.apiKey
  )
}

/**
 * Create/edit drawer for one usage account.
 *
 * The form is controlled state rather than an antd Form: every field has an
 * explicit initial value and the dirty check compares against that snapshot,
 * so a Drawer close never silently discards what the user typed. The API key
 * only ever lives in this component's state and in the IPC payload — it is not
 * echoed, logged or put into the store (the public account shape has `hasKey`).
 */
export function AccountDrawer({
  open,
  account,
  providers,
  initialProviderId,
  onClose
}: AccountDrawerProps): React.JSX.Element {
  const { message, modal } = App.useApp()
  const [fields, setFields] = useState<FormFields>(EMPTY_FIELDS)
  const [initial, setInitial] = useState<FormFields>(EMPTY_FIELDS)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [testError, setTestError] = useState('')
  const [testResult, setTestResult] = useState<UsageResult | null>(null)

  const editing = account !== null

  // Re-seed on every open / target change. `providers` is deliberately not a
  // dependency: hydrate() may land after the drawer opened, and resetting the
  // form then would erase whatever the user had typed.
  useEffect(() => {
    if (!open) return
    const providerId = account?.providerId ?? initialProviderId ?? ''
    const provider = providers.find((item) => item.id === providerId)
    const next: FormFields = {
      providerId,
      label: account?.label ?? '',
      // Editing keeps the stored (possibly empty) region; creating defaults to
      // the provider's first region.
      regionId: account ? (account.regionId ?? '') : (provider?.regions?.[0]?.id ?? ''),
      // Public (non-secret) gateway fields are echoed back when editing.
      baseUrl: account?.baseUrl ?? '',
      userId: account?.userId ?? '',
      currency: account?.currency ?? '',
      enabled: account?.enabled ?? true,
      apiKey: ''
    }
    setFields(next)
    setInitial(next)
    setSaving(false)
    setTesting(false)
    setSaveError('')
    setTestError('')
    setTestResult(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, account, initialProviderId])

  // Drop anything typed (especially the API key) as soon as the drawer closes;
  // the next open re-seeds from the account/props.
  useEffect(() => {
    if (open) return
    setFields(EMPTY_FIELDS)
    setInitial(EMPTY_FIELDS)
    setSaveError('')
    setTestError('')
    setTestResult(null)
    setSaving(false)
    setTesting(false)
  }, [open])

  const provider = providers.find((item) => item.id === fields.providerId)
  const regions = provider?.regions ?? []
  const requiresBaseUrl = provider?.requiresBaseUrl === true
  const requiresUserId = provider?.requiresUserId === true
  const supportsCurrencyOverride = provider?.supportsCurrencyOverride === true
  const currency: '' | UsageCurrencyOverride =
    supportsCurrencyOverride && (fields.currency === 'CNY' || fields.currency === 'USD')
      ? fields.currency
      : ''
  const dirty = !sameFields(fields, initial)

  const requestClose = (): void => {
    if (saving) return
    if (!dirty) {
      onClose()
      return
    }
    modal.confirm({
      title: t('usage.drawer.discardTitle'),
      content: t('usage.drawer.discardContent'),
      okText: t('usage.drawer.discardOk'),
      okButtonProps: { danger: true },
      cancelText: t('usage.drawer.keepEditing'),
      onOk: onClose
    })
  }

  const handleProviderChange = (providerId: string): void => {
    const next = providers.find((item) => item.id === providerId)
    setFields((prev) => ({
      ...prev,
      providerId,
      regionId: next?.regions?.[0]?.id ?? '',
      // Gateway fields belong to the previous provider; never carry them over.
      baseUrl: '',
      userId: '',
      currency: ''
    }))
    setSaveError('')
    setTestError('')
    setTestResult(null)
  }

  const apiKey = fields.apiKey.trim()
  const baseUrl = fields.baseUrl.trim()
  const userId = fields.userId.trim()
  const canTest =
    apiKey.length > 0 &&
    fields.providerId.length > 0 &&
    (!requiresBaseUrl || baseUrl.length > 0) &&
    (!requiresUserId || userId.length > 0) &&
    !testing &&
    !saving
  const testBlockedHint = !canTest
    ? apiKey.length === 0
      ? t('usage.drawer.testNeedKey')
      : requiresBaseUrl && baseUrl.length === 0
        ? t('usage.drawer.baseUrlRequired')
        : requiresUserId && userId.length === 0
          ? t('usage.drawer.userIdRequired')
          : undefined
    : undefined

  const handleTest = async (): Promise<void> => {
    if (!canTest) {
      if (fields.providerId.length > 0 && apiKey.length > 0) {
        if (requiresBaseUrl && baseUrl.length === 0) setTestError(t('usage.drawer.baseUrlRequired'))
        else if (requiresUserId && userId.length === 0) setTestError(t('usage.drawer.userIdRequired'))
      }
      return
    }
    setTesting(true)
    setTestError('')
    setTestResult(null)
    try {
      const result = await window.api.usageTest(
        fields.providerId,
        apiKey,
        fields.regionId.length > 0 ? fields.regionId : undefined,
        requiresBaseUrl ? baseUrl : undefined,
        requiresUserId ? userId : undefined,
        currency.length > 0 ? currency : undefined
      )
      setTestResult(result)
    } catch (error) {
      setTestError(errorText(error))
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async (): Promise<void> => {
    if (fields.providerId.length === 0) {
      setSaveError(t('usage.drawer.providerRequired'))
      return
    }
    if (requiresBaseUrl && baseUrl.length === 0) {
      setSaveError(t('usage.drawer.baseUrlRequired'))
      return
    }
    if (requiresUserId && userId.length === 0) {
      setSaveError(t('usage.drawer.userIdRequired'))
      return
    }
    setSaving(true)
    setSaveError('')
    try {
      const saved = await useUsageStore.getState().saveAccount({
        id: account?.id ?? '',
        providerId: fields.providerId,
        enabled: fields.enabled,
        ...(fields.label.trim().length > 0 ? { label: fields.label.trim() } : {}),
        ...(regions.length > 0 && fields.regionId.length > 0 ? { regionId: fields.regionId } : {}),
        ...(requiresBaseUrl && baseUrl.length > 0 ? { baseUrl } : {}),
        ...(requiresUserId && userId.length > 0 ? { userId } : {}),
        ...(currency !== '' ? { currency } : {}),
        ...(apiKey.length > 0 ? { apiKey } : {})
      })
      message.success(t('usage.drawer.saved'))
      onClose()
      // Pull real numbers once the credential is saved; the drawer closes
      // first so a slow provider never traps the user behind a spinner.
      if (fields.enabled && saved.hasKey) {
        void useUsageStore
          .getState()
          .refresh()
          .catch((error: unknown) => {
            message.error(
              t('usage.accounts.refreshFailed', { message: errorText(error) })
            )
          })
      }
    } catch (error) {
      setSaveError(t('usage.drawer.saveFailed', { message: errorText(error) }))
    } finally {
      setSaving(false)
    }
  }

  const testSummary = formatResultSummary(testResult)
  const testMetric: MetricSummary | undefined =
    testSummary.kind === 'ok' ? testSummary.metric : undefined

  return (
    <Drawer
      open={open}
      title={editing ? t('usage.drawer.editTitle') : t('usage.drawer.createTitle')}
      width={460}
      onClose={requestClose}
      destroyOnHidden
      mask={{ closable: !saving }}
      footer={
        <div className="usage-drawer-footer">
          <Button onClick={requestClose} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button type="primary" loading={saving} onClick={() => void handleSave()}>
            {t('usage.drawer.save')}
          </Button>
        </div>
      }
    >
      <div className="usage-drawer-form">
        <div className="usage-drawer-field">
          <label className="usage-drawer-label">{t('usage.drawer.provider')}</label>
          {editing ? (
            <div className="usage-drawer-provider">
              <ProviderMark
                slug={provider?.logo}
                name={provider?.name ?? account?.providerId ?? ''}
                size={26}
              />
              <span>{provider?.name ?? account?.providerId}</span>
            </div>
          ) : (
            <Select
              className="usage-drawer-control"
              value={fields.providerId.length > 0 ? fields.providerId : undefined}
              placeholder={t('usage.accounts.chooseProvider')}
              onChange={handleProviderChange}
              options={[...providers]
                .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
                .map((item) => ({
                  value: item.id,
                  label: item.name
                }))}
            />
          )}
        </div>

        <div className="usage-drawer-field">
          <label className="usage-drawer-label">{t('usage.drawer.label')}</label>
          <Input
            className="usage-drawer-control"
            value={fields.label}
            maxLength={60}
            placeholder={t('usage.drawer.labelPlaceholder')}
            onChange={(event) => setFields((prev) => ({ ...prev, label: event.target.value }))}
          />
        </div>

        {regions.length > 0 && (
          <div className="usage-drawer-field">
            <label className="usage-drawer-label">{t('usage.drawer.region')}</label>
            <Select
              className="usage-drawer-control"
              value={fields.regionId.length > 0 ? fields.regionId : undefined}
              onChange={(value: string) => {
                setFields((prev) => ({ ...prev, regionId: value }))
                setTestResult(null)
                setTestError('')
              }}
              options={regions.map((region) => ({ value: region.id, label: region.label }))}
            />
          </div>
        )}

        {requiresBaseUrl && (
          <div className="usage-drawer-field">
            <label className="usage-drawer-label">{t('usage.drawer.baseUrl')}</label>
            <Input
              className="usage-drawer-control"
              value={fields.baseUrl}
              maxLength={200}
              autoComplete="off"
              placeholder={t('usage.drawer.baseUrlPlaceholder')}
              onChange={(event) => {
                const value = event.target.value
                setFields((prev) => ({ ...prev, baseUrl: value }))
                setTestResult(null)
                setTestError('')
                setSaveError('')
              }}
            />
            <div className="usage-drawer-hint">{t('usage.drawer.baseUrlHint')}</div>
          </div>
        )}

        {requiresUserId && (
          <div className="usage-drawer-field">
            <label className="usage-drawer-label">{t('usage.drawer.userId')}</label>
            <Input
              className="usage-drawer-control"
              value={fields.userId}
              maxLength={120}
              autoComplete="off"
              placeholder={t('usage.drawer.userIdPlaceholder')}
              onChange={(event) => {
                const value = event.target.value
                setFields((prev) => ({ ...prev, userId: value }))
                setTestResult(null)
                setTestError('')
                setSaveError('')
              }}
            />
            <div className="usage-drawer-hint">{t('usage.drawer.userIdHint')}</div>
          </div>
        )}

        {supportsCurrencyOverride && (
          <div className="usage-drawer-field">
            <label className="usage-drawer-label">{t('usage.drawer.currency')}</label>
            <Select
              className="usage-drawer-control"
              value={fields.currency}
              onChange={(value: '' | UsageCurrencyOverride) => {
                setFields((prev) => ({ ...prev, currency: value }))
                setTestResult(null)
                setTestError('')
                setSaveError('')
              }}
              options={[
                { value: '', label: t('usage.drawer.currencyAuto') },
                { value: 'CNY', label: t('usage.drawer.currencyCny') },
                { value: 'USD', label: t('usage.drawer.currencyUsd') }
              ]}
            />
            <div className="usage-drawer-hint">{t('usage.drawer.currencyHint')}</div>
          </div>
        )}

        <div className="usage-drawer-switch-row">
          <span className="usage-drawer-label">{t('usage.drawer.enabled')}</span>
          <Switch
            checked={fields.enabled}
            onChange={(checked) => setFields((prev) => ({ ...prev, enabled: checked }))}
          />
        </div>

        <div className="usage-drawer-field">
          <label className="usage-drawer-label">{t('usage.drawer.apiKey')}</label>
          <div className="usage-drawer-key-row">
            <Input.Password
              className="usage-drawer-control"
              value={fields.apiKey}
              autoComplete="off"
              placeholder={
                editing && account?.hasKey
                  ? t('usage.drawer.apiKeyKeep')
                  : t('usage.drawer.apiKeyPlaceholder')
              }
              onChange={(event) => {
                setFields((prev) => ({ ...prev, apiKey: event.target.value }))
                setTestResult(null)
                setTestError('')
                setSaveError('')
              }}
            />
            <Tooltip title={testBlockedHint}>
              <span>
                <Button disabled={!canTest} loading={testing} onClick={() => void handleTest()}>
                  {t('usage.drawer.test')}
                </Button>
              </span>
            </Tooltip>
          </div>
          {editing && account?.hasKey && (
            <div className="usage-drawer-hint">{t('usage.drawer.apiKeyStored')}</div>
          )}
        </div>

        {testError && (
          <Alert type="error" showIcon message={t('usage.drawer.testFailed')} description={testError} />
        )}
        {testSummary.kind === 'error' && (
          <Alert
            type="error"
            showIcon
            message={t('usage.drawer.testFailed')}
            description={testSummary.errorText ?? t(testSummary.textKey)}
          />
        )}
        {testSummary.kind === 'unconfigured' && (
          <Alert type="warning" showIcon message={t('usage.drawer.testFailed')} description={t('usage.drawer.apiKeyRequired')} />
        )}
        {testSummary.kind === 'ok' && (
          <Alert
            type="success"
            showIcon
            message={t('usage.drawer.testOk')}
            description={
              testMetric
                ? `${testMetric.label}: ${testMetric.value}`
                : t('usage.drawer.testNoMetrics')
            }
          />
        )}

        {saveError && <Alert type="error" showIcon message={saveError} />}
      </div>
    </Drawer>
  )
}

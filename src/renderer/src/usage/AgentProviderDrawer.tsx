import { useEffect, useState } from 'react'
import { App, Button, Checkbox, Drawer, Input, Select, Switch, Tooltip } from 'antd'
import { CheckOutlined, CloudDownloadOutlined, PlusOutlined } from '@ant-design/icons'

import { t } from '@shared/i18n'
import type {
  AgentId,
  AgentModelInput,
  AgentModelListResult,
  AgentProvider,
  AgentProviderInput
} from '@shared/usage/agentConfig'
import { AgentModelEditor, type AgentModelDraft } from './AgentModelEditor'

export interface AgentProviderDrawerProps {
  agent: AgentId
  open: boolean
  /** undefined = 创建模式 */
  provider: AgentProvider | undefined
  /** 该 agent 接受的协议值；填错会在请求时静默失败 */
  protocols: readonly string[]
  /** 该 agent 是否为每个 provider 存启用开关（mcode） */
  supportsEnabled: boolean
  onSave: (input: AgentProviderInput) => Promise<string | null>
  onClose: () => void
}

function emptyDraft(): AgentModelDraft {
  return {
    id: '',
    originalId: '',
    model: '',
    displayName: '',
    contextLimit: '',
    outputLimit: '',
    inputModalities: ['text'],
    capabilities: [],
    supportEfforts: [],
    defaultEffort: '',
    offEffort: '',
    persisted: false,
    expanded: true
  }
}

/** 把加载的模型投成可编辑草稿，保留每个已存值 */
function toDrafts(provider: AgentProvider | undefined): AgentModelDraft[] {
  if (!provider) return []
  return provider.models.map((model) => ({
    id: model.id,
    originalId: model.id,
    model: model.model,
    displayName: model.displayName,
    contextLimit: model.contextLimit ? String(model.contextLimit) : '',
    outputLimit: model.outputLimit ? String(model.outputLimit) : '',
    inputModalities: model.inputModalities.length > 0 ? model.inputModalities : ['text'],
    capabilities: model.capabilities,
    supportEfforts: model.supportEfforts,
    defaultEffort: model.defaultEffort ?? '',
    offEffort: model.offEffort ?? '',
    persisted: true,
    expanded: false
  }))
}

/**
 * 草稿 → wire 形状。
 *
 * 两条规则让未触碰的模型在文件里逐字节不变：
 *   - 空数字保持 undefined，已存值因此存活；
 *   - 显示名只在文件本来就有、或用户真的改了时才发送 —— `AgentModel.displayName`
 *     渲染时回退到 wire 名，把回退值写回去会给记录平白加一个字段。
 *
 * 改过的 id 带着旧值同行，写入路径才能移动记录：没有它，「一个没见过的 id」
 * 与「删掉一个再加一个」无法区分。
 */
function toModelInput(draft: AgentModelDraft, provider: AgentProvider | undefined): AgentModelInput {
  const id = draft.id.trim()
  // 重命名的模型仍按加载时的 id 找原记录，未触碰的字段因此继续来自已存记录。
  const original = provider?.models.find((m) => m.id === (draft.originalId || id))
  const displayName = draft.displayName.trim()
  const wire = draft.model.trim()
  const displayNameNeeded = original === undefined || displayName !== original.displayName
  const wireNeeded = original === undefined || wire !== original.model
  return {
    id,
    originalId: draft.originalId && draft.originalId !== id ? draft.originalId : undefined,
    displayName: original?.displayNameExplicit || displayNameNeeded ? displayName : undefined,
    model: wireNeeded && wire !== '' ? wire : undefined,
    contextLimit: draft.contextLimit ? Number(draft.contextLimit) : undefined,
    outputLimit: draft.outputLimit ? Number(draft.outputLimit) : undefined,
    inputModalities: draft.inputModalities,
    capabilities: draft.capabilities,
    supportEfforts: draft.supportEfforts,
    // 清除默认值必须以 ''（删除）抵达文件，而不是 undefined（保留）—— 否则一个
    // 默认档位已不在阶梯里的模型会继续指向不再声明的档位。
    defaultEffort: draft.defaultEffort || (original?.defaultEffort ? '' : undefined),
    offEffort: draft.offEffort || (original?.offEffort ? '' : undefined)
  }
}

/**
 * 模型草稿的顺序不敏感指纹。
 *
 * 只用来回答未保存关闭确认里的「有没有改过」，所以多选字段在这里排序 —— 真正写入
 * 的顺序是用户看到的顺序，不是这个比较碰巧观察到的顺序。
 */
function fingerprint(drafts: AgentModelDraft[]): string {
  return JSON.stringify(
    drafts.map((d) => [
      d.id,
      d.originalId,
      d.model,
      d.displayName,
      d.contextLimit,
      d.outputLimit,
      [...d.inputModalities].sort(),
      [...d.capabilities].sort(),
      [...d.supportEfforts].sort(),
      d.defaultEffort,
      d.offEffort
    ])
  )
}

/**
 * 创建/编辑一个 provider，包括它的模型列表。
 *
 * provider 存储标识刻意不可编辑：kimi 用 section 名作键，重命名要在同一次写入里
 * 改写每个模型别名和 `provider` 字段；mcode 创建时派生键并视为不可变。显示名对
 * mcode/opencode 可编辑，对 kimi 禁用（两者是同一个字符串）。
 *
 * 「拉取模型」通过主进程查询 provider 自己的 `/models` 端点；表单里刚输入的值优先，
 * 缺的从文件补 —— 所以创建中与编辑既有 provider 都能用。
 */
export function AgentProviderDrawer({
  agent,
  open,
  provider,
  protocols,
  supportsEnabled,
  onSave,
  onClose
}: AgentProviderDrawerProps): React.JSX.Element {
  const { modal } = App.useApp()
  const isNew = provider === undefined

  const [name, setName] = useState('')
  const [protocol, setProtocol] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [clearKey, setClearKey] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [models, setModels] = useState<AgentModelDraft[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [fetching, setFetching] = useState(false)
  const [fetchResult, setFetchResult] = useState<AgentModelListResult | null>(null)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())

  useEffect(() => {
    if (!open) return
    setName(provider?.name ?? '')
    setProtocol(provider?.protocol ?? protocols[0] ?? '')
    setBaseUrl(provider?.baseUrl ?? '')
    // 空 = 保留已存凭据，所以字段总是从空开始 —— 已存值绝不往返。
    setApiKey('')
    setShowKey(false)
    setClearKey(false)
    setEnabled(provider?.enabled ?? true)
    setModels(toDrafts(provider))
    setSaving(false)
    setError(null)
    setFetching(false)
    setFetchResult(null)
    setPicked(new Set())
  }, [open, provider, protocols])

  const defaultProtocol = provider?.protocol ?? protocols[0] ?? ''
  const isDirty =
    name !== (provider?.name ?? '') ||
    protocol !== defaultProtocol ||
    baseUrl !== (provider?.baseUrl ?? '') ||
    apiKey !== '' ||
    clearKey ||
    enabled !== (provider?.enabled ?? true) ||
    fingerprint(models) !== fingerprint(toDrafts(provider))

  const requestClose = (): void => {
    if (!isDirty || saving) {
      onClose()
      return
    }
    modal.confirm({
      title: t('usage.agents.unsavedTitle'),
      content: t('usage.agents.unsavedHint'),
      okText: t('usage.agents.discardChanges'),
      cancelText: t('usage.agents.keepEditing'),
      okButtonProps: { danger: true },
      onOk: onClose
    })
  }

  const patchModel = (index: number, patch: Partial<AgentModelDraft>): void =>
    setModels((prev) => prev.map((m, i) => (i === index ? { ...m, ...patch } : m)))

  const handleFetch = async (): Promise<void> => {
    const api = window.api
    if (!api?.agentConfigListModels) return
    setFetching(true)
    setFetchResult(null)
    setPicked(new Set())
    try {
      const result = await api.agentConfigListModels(agent, provider?.id ?? '', {
        baseUrl: baseUrl.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        protocol: protocol || undefined
      })
      if (result.ok) {
        const known = new Set(models.map((m) => m.id.trim()))
        const fresh = (result.models ?? []).filter((id) => !known.has(id))
        setFetchResult({ ...result, models: fresh })
        setPicked(new Set(fresh))
      } else {
        setFetchResult(result)
      }
    } finally {
      setFetching(false)
    }
  }

  const addPicked = (): void => {
    const additions = [...picked].map((id) => ({ ...emptyDraft(), id }))
    setModels((prev) => [...prev, ...additions])
    setFetchResult(null)
    setPicked(new Set())
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    const payload: AgentProviderInput = {
      originalId: provider?.id,
      // 创建模式下主进程从名称派生存储键；这个值只是用名称原样作键的 agent 的兜底。
      id: provider?.id ?? name.trim(),
      name: name.trim(),
      protocol,
      baseUrl: baseUrl.trim() || undefined,
      // undefined 保留、值替换、'' 清除 —— 未触碰的字段什么都不发，已存凭据绝不
      // 经 UI 往返。
      apiKey: clearKey ? '' : apiKey === '' ? undefined : apiKey,
      enabled: supportsEnabled ? enabled : undefined,
      models: models.filter((m) => m.id.trim() !== '').map((m) => toModelInput(m, provider))
    }
    const failure = await onSave(payload)
    setSaving(false)
    if (failure) setError(failure)
    else onClose()
  }

  const fetchedModels = fetchResult?.ok ? (fetchResult.models ?? []) : []
  // kimi 的显示名就是存储键，所以编辑时不能改；其余两家显示名只是名字。
  const nameEditable = isNew || agent !== 'kimi'

  return (
    <Drawer
      open={open}
      onClose={requestClose}
      width={620}
      title={isNew ? t('usage.agents.newProviderTitle') : t('usage.agents.editProviderTitle')}
      destroyOnHidden
      className="usage-agents-drawer"
      footer={
        <div className="usage-agents-drawer-footer">
          <Button
            type="primary"
            data-action="save-provider"
            loading={saving}
            disabled={name.trim() === ''}
            icon={<CheckOutlined />}
            onClick={() => void handleSave()}
          >
            {saving ? t('usage.agents.saving') : t('usage.agents.save')}
          </Button>
          <Button onClick={requestClose}>{t('usage.agents.cancel')}</Button>
        </div>
      }
    >
      <div className="usage-agents-form">
        {supportsEnabled && (
          <label className="usage-agents-inline-switch">
            <Switch size="small" checked={enabled} onChange={setEnabled} />
            <span>{t('usage.agents.enabled')}</span>
          </label>
        )}

        {!isNew && (
          <div className="usage-agents-field">
            <span className="usage-agents-field-label">{t('usage.agents.providerId')}</span>
            <span className="usage-agents-mono">{provider?.id}</span>
            <span className="usage-agents-hint">{t('usage.agents.providerIdHint')}</span>
          </div>
        )}

        <label className="usage-agents-field">
          <span className="usage-agents-field-label">{t('usage.agents.providerName')}</span>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('usage.agents.providerNamePlaceholder')}
            disabled={!nameEditable}
          />
          {isNew && <span className="usage-agents-hint">{t('usage.agents.providerNameHint')}</span>}
        </label>

        <label className="usage-agents-field">
          <span className="usage-agents-field-label">{t('usage.agents.protocol')}</span>
          <Select
            value={protocol}
            onChange={setProtocol}
            options={protocols.map((p) => ({ value: p, label: p }))}
          />
          <span className="usage-agents-hint">{t('usage.agents.protocolHint')}</span>
        </label>

        <label className="usage-agents-field">
          <span className="usage-agents-field-label">{t('usage.agents.baseUrl')}</span>
          <Input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={t('usage.agents.baseUrlPlaceholder')}
            spellCheck={false}
            className="usage-agents-mono"
          />
        </label>

        <div className="usage-agents-field">
          <span className="usage-agents-field-label">{t('usage.agents.apiKey')}</span>
          <Input.Password
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value)
              if (e.target.value !== '') setClearKey(false)
            }}
            placeholder={t('usage.agents.apiKeyPlaceholder')}
            autoComplete="off"
            spellCheck={false}
            className="usage-agents-mono"
            visibilityToggle={{
              visible: showKey,
              onVisibleChange: setShowKey
            }}
            disabled={clearKey}
          />
          {!isNew && provider?.hasKey && (
            <Checkbox
              checked={clearKey}
              onChange={(e) => {
                setClearKey(e.target.checked)
                if (e.target.checked) setApiKey('')
              }}
            >
              {t('usage.agents.clearKey')}
            </Checkbox>
          )}
          <span className="usage-agents-hint">
            {clearKey ? t('usage.agents.clearKeyHint') : t('usage.agents.apiKeyKeepHint')}
          </span>
        </div>

        <div className="usage-agents-models-panel">
          <div className="usage-agents-models-head">
            <span className="usage-agents-field-label">{t('usage.agents.modelsLabel')}</span>
            <div className="usage-agents-row-actions">
              <Tooltip title={fetching ? t('usage.agents.fetching') : t('usage.agents.fetchModels')}>
                <Button
                  type="text"
                  size="small"
                  data-action="fetch-models"
                  loading={fetching}
                  disabled={baseUrl.trim() === ''}
                  icon={<CloudDownloadOutlined />}
                  onClick={() => void handleFetch()}
                >
                  {t('usage.agents.fetchModels')}
                </Button>
              </Tooltip>
              <Button
                type="text"
                size="small"
                icon={<PlusOutlined />}
                onClick={() => setModels((prev) => [...prev, emptyDraft()])}
              >
                {t('usage.agents.addModel')}
              </Button>
            </div>
          </div>

          {fetchResult && (
            <div className="usage-agents-fetch-result" data-fetch-result>
              {fetchResult.ok ? (
                <>
                  <div className="usage-agents-fetch-head">
                    <span>
                      {t('usage.agents.fetchOk', { n: fetchedModels.length })}
                      {fetchResult.usedUrl ? (
                        <span className="usage-agents-muted"> · {fetchResult.usedUrl}</span>
                      ) : null}
                    </span>
                    {fetchedModels.length > 0 && (
                      <Button
                        type="text"
                        size="small"
                        data-action="toggle-all-models"
                        onClick={() =>
                          setPicked((prev) =>
                            prev.size === fetchedModels.length
                              ? new Set()
                              : new Set(fetchedModels)
                          )
                        }
                      >
                        {picked.size === fetchedModels.length
                          ? t('usage.agents.deselectAll')
                          : t('usage.agents.selectAll')}
                      </Button>
                    )}
                  </div>
                  {fetchedModels.length === 0 ? (
                    <p className="usage-agents-muted">{t('usage.agents.fetchNone')}</p>
                  ) : (
                    <>
                      <div className="usage-agents-fetch-list">
                        {fetchedModels.map((id) => (
                          <Checkbox
                            key={id}
                            checked={picked.has(id)}
                            onChange={(e) =>
                              setPicked((prev) => {
                                const next = new Set(prev)
                                if (e.target.checked) next.add(id)
                                else next.delete(id)
                                return next
                              })
                            }
                          >
                            {id}
                          </Checkbox>
                        ))}
                      </div>
                      <Button
                        type="primary"
                        size="small"
                        data-action="add-picked-models"
                        disabled={picked.size === 0}
                        onClick={addPicked}
                      >
                        {t('usage.agents.addSelected', { n: picked.size })}
                      </Button>
                    </>
                  )}
                </>
              ) : (
                <p className="usage-agents-danger">
                  {t('usage.agents.fetchFailed', { message: fetchResult.message ?? '' })}
                </p>
              )}
            </div>
          )}

          {models.length === 0 ? (
            <p className="usage-agents-muted">{t('usage.agents.noModels')}</p>
          ) : (
            <div className="usage-agents-model-editors">
              {models.map((draft, index) => (
                <AgentModelEditor
                  key={`${index}-${draft.persisted ? draft.originalId || draft.id : 'new'}`}
                  draft={draft}
                  original={provider?.models.find(
                    (m) => m.id === (draft.originalId || draft.id)
                  )}
                  onChange={(patch) => patchModel(index, patch)}
                  onRemove={() => setModels((prev) => prev.filter((_, i) => i !== index))}
                />
              ))}
            </div>
          )}
        </div>

        {error && <p className="usage-agents-danger">{error}</p>}
      </div>
    </Drawer>
  )
}

import { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Empty, Input, Segmented, Spin, Tooltip } from 'antd'
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'

import { t } from '@shared/i18n'
import {
  AGENT_IDS,
  KIMI_PROTOCOLS,
  MCODE_PROTOCOLS,
  OPENCODE_PACKAGES,
  countModels,
  filterProviders,
  parseAgentConfigPayload,
  type AgentConfigPayload,
  type AgentId,
  type AgentProvider,
  type AgentProviderInput
} from '@shared/usage/agentConfig'
import { AgentProviderCard } from './AgentProviderCard'
import { AgentProviderDrawer } from './AgentProviderDrawer'
import { LocalUsageCard } from './LocalUsageCard'

/** 专有名词 —— 品牌名，不翻译 */
const AGENT_LABELS: Record<AgentId, string> = {
  kimi: 'Kimi Code',
  mcode: 'MiniMax Code',
  opencode: 'OpenCode'
}

/** 各 agent 的协议选项；opencode 的是运行时包名 */
const AGENT_PROTOCOLS: Record<AgentId, readonly string[]> = {
  kimi: KIMI_PROTOCOLS,
  mcode: MCODE_PROTOCOLS,
  opencode: OPENCODE_PACKAGES
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

/** 降级原因 → 展示文案 */
function noteText(note: string | undefined): string {
  if (note?.startsWith('parse-error')) return t('usage.agents.parseError')
  if (note === 'unreadable') return t('usage.agents.noteUnreadable')
  if (note === 'too-large') return t('usage.agents.noteTooLarge')
  if (note === 'invalid-payload') return t('usage.agents.invalidPayload')
  return t('usage.agents.notInstalledHint')
}

interface GlobalEntry {
  key: string
  label: string
  value: string
}

/** 当前 agent 有值的全局设置，供只读摘要展示 */
function globalEntries(agent: AgentId, payload: AgentConfigPayload): GlobalEntry[] {
  const g = payload.globals
  const out: GlobalEntry[] = []
  if (g.defaultModel) {
    out.push({
      key: 'defaultModel',
      label: t('usage.agents.global.defaultModel'),
      value: g.defaultModel
    })
  }
  if (agent === 'kimi' && g.defaultProvider) {
    out.push({
      key: 'defaultProvider',
      label: t('usage.agents.global.defaultProvider'),
      value: g.defaultProvider
    })
  }
  if (agent === 'kimi' && g.defaultPermissionMode) {
    out.push({
      key: 'defaultPermissionMode',
      label: t('usage.agents.global.defaultPermissionMode'),
      value: g.defaultPermissionMode
    })
  }
  if (agent === 'mcode' && g.permissionMode) {
    out.push({
      key: 'permissionMode',
      label: t('usage.agents.global.permissionMode'),
      value: g.permissionMode
    })
  }
  if (agent === 'mcode' && g.defaultModelVariant) {
    out.push({
      key: 'defaultModelVariant',
      label: t('usage.agents.global.defaultModelVariant'),
      value: g.defaultModelVariant
    })
  }
  return out
}

/**
 * 智能体管理视图（P5）：读取并编辑本机编码智能体的 provider 配置。
 *
 * 配置读写在主进程，所以浏览器构建得到的是解释性空态而不是失败。每次写入后重新
 * 读取，让 compare-and-swap 令牌与磁盘同步。
 *
 * 顶部留了 `data-slot="local-usage"` 区域给 P6 的 LocalUsageCard：本地面板与
 * Agent 配置同属「本机智能体」页，但数据源与刷新节奏不同，所以是两个独立区块。
 */
export function AgentsView(): React.JSX.Element {
  const api = window.api
  const bridgeAvailable = typeof api?.agentConfigRead === 'function'

  const [agent, setAgent] = useState<AgentId>('kimi')
  const [payload, setPayload] = useState<AgentConfigPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [drawer, setDrawer] = useState<{ open: boolean; provider: AgentProvider | undefined }>({
    open: false,
    provider: undefined
  })
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const reload = async (id: AgentId): Promise<void> => {
    if (!api?.agentConfigRead) return
    setLoading(true)
    setActionError(null)
    try {
      const raw = await api.agentConfigRead(id)
      setPayload(parseAgentConfigPayload(id, raw))
    } catch (e) {
      setPayload(null)
      setActionError(t('usage.agents.loadFailed', { message: errorText(e) }))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setExpanded(new Set())
    setQuery('')
    setNotice(null)
    // Never render the previous agent's providers under the new agent's label
    // while the read is in flight.
    setPayload(null)
    if (bridgeAvailable) void reload(agent)
    // 只随 agent 重跑：reload 只捕获 api 与 setter，每次渲染都是同一行为。
  }, [agent, bridgeAvailable])

  const providers = useMemo(
    () => filterProviders(payload?.providers ?? [], query),
    [payload, query]
  )

  const toggle = (id: string): void =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const handleSave = async (input: AgentProviderInput): Promise<string | null> => {
    if (!api?.agentConfigSave || !payload) {
      return t('usage.agents.saveFailed', { message: t('usage.agents.saveFailedGeneric') })
    }
    try {
      const result = await api.agentConfigSave(agent, payload.revision, input)
      if (!result.ok) return t('usage.agents.saveFailed', { message: result.message ?? '' })
      setNotice(
        result.backupPath ? t('usage.agents.savedWithBackup', { path: result.backupPath }) : null
      )
      await reload(agent)
      return null
    } catch (e) {
      return t('usage.agents.saveFailed', { message: errorText(e) })
    }
  }

  /** 卡片自己的确认已答复后才调用 */
  const removeProvider = async (provider: AgentProvider): Promise<void> => {
    if (!api?.agentConfigRemove || !payload) return
    try {
      const result = await api.agentConfigRemove(agent, payload.revision, provider.id)
      if (!result.ok) {
        setActionError(t('usage.agents.saveFailed', { message: result.message ?? '' }))
        return
      }
      setNotice(
        result.backupPath ? t('usage.agents.savedWithBackup', { path: result.backupPath }) : null
      )
      await reload(agent)
    } catch (e) {
      setActionError(t('usage.agents.saveFailed', { message: errorText(e) }))
    }
  }

  const protocols = AGENT_PROTOCOLS[agent]
  const totalModels = payload ? countModels(payload.providers) : 0
  const globals = payload && payload.installed ? globalEntries(agent, payload) : []
  // The browser build installs a stub API, so the probe succeeds and reports
  // `browser-unavailable`; that is the desktop-only state, not a missing file.
  const desktopOnly = !bridgeAvailable || payload?.note === 'browser-unavailable'

  return (
    <div className="usage-agents" data-agent-config={agent}>
      <div className="usage-agents-inner">
        {/* P6 LocalUsageCard：与本机 Agent 配置同属一个页面。 */}
        <div className="usage-agents-local-slot" data-slot="local-usage">
          <LocalUsageCard />
        </div>

        <div className="usage-agents-header">
          <div className="usage-agents-heading">
            <h2 className="usage-agents-title">{t('usage.agents.title')}</h2>
            <p className="usage-agents-desc">{t('usage.agents.desc')}</p>
          </div>
          <div className="usage-agents-header-actions">
            <Segmented
              value={agent}
              onChange={(value) => setAgent(value as AgentId)}
              options={AGENT_IDS.map((id) => ({ value: id, label: AGENT_LABELS[id] }))}
            />
            {bridgeAvailable && (
              <Tooltip title={t('usage.agents.reload')}>
                <Button
                  icon={<ReloadOutlined />}
                  loading={loading}
                  aria-label={t('usage.agents.reload')}
                  onClick={() => void reload(agent)}
                />
              </Tooltip>
            )}
          </div>
        </div>

        {desktopOnly ? (
          <div className="usage-agents-empty">
            <Empty
              description={
                <>
                  <div className="usage-agents-empty-title">{t('usage.agents.desktopOnlyTitle')}</div>
                  <div className="usage-agents-muted">{t('usage.agents.desktopOnlyDesc')}</div>
                </>
              }
            />
          </div>
        ) : loading && !payload ? (
          <div className="usage-agents-loading">
            <Spin size="small" /> {t('usage.agents.loading')}
          </div>
        ) : payload && !payload.installed ? (
          <div className="usage-agents-empty">
            <div className="usage-agents-empty-title">
              {t('usage.agents.notInstalled', { agent: AGENT_LABELS[agent] })}
            </div>
            <div className="usage-agents-muted">{noteText(payload.note)}</div>
            {payload.note?.startsWith('parse-error') && (
              <p className="usage-agents-error-detail">{payload.note}</p>
            )}
            {payload.configPath && (
              <p className="usage-agents-path-line">
                <span className="usage-agents-field-label">{t('usage.agents.configPath')}</span>
                <code className="usage-agents-mono">{payload.configPath}</code>
              </p>
            )}
            {payload.candidates && payload.candidates.length > 0 && (
              <div className="usage-agents-candidates">
                <span className="usage-agents-field-label">{t('usage.agents.candidatesLabel')}</span>
                <ul>
                  {payload.candidates.map((candidate) => (
                    <li key={candidate} className="usage-agents-mono">
                      {candidate}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : payload ? (
          <div className="usage-agents-body">
            <div className="usage-agents-meta">
              <div className="usage-agents-path-line">
                <span className="usage-agents-field-label">{t('usage.agents.configPath')}</span>
                <code className="usage-agents-mono">{payload.configPath}</code>
              </div>
              <div className="usage-agents-globals" data-globals>
                <span className="usage-agents-field-label">{t('usage.agents.globalsTitle')}</span>
                {globals.length === 0 ? (
                  <span className="usage-agents-muted">{t('usage.agents.globalsEmpty')}</span>
                ) : (
                  globals.map((entry) => (
                    <span key={entry.key} className="usage-agents-global-chip">
                      <span className="usage-agents-muted">{entry.label}</span>
                      <span className="usage-agents-mono">{entry.value}</span>
                    </span>
                  ))
                )}
              </div>
            </div>

            <div className="usage-agents-toolbar">
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('usage.agents.searchPlaceholder')}
                prefix={<SearchOutlined />}
                allowClear
                className="usage-agents-search"
              />
              <span className="usage-agents-count">
                {t('usage.agents.providersSummary', {
                  providers: payload.providers.length,
                  models: totalModels
                })}
              </span>
              <Button
                type="primary"
                data-action="add-provider"
                icon={<PlusOutlined />}
                onClick={() => setDrawer({ open: true, provider: undefined })}
              >
                {t('usage.agents.addProvider')}
              </Button>
            </div>

            {!payload.cliAvailable && (
              <Alert type="info" showIcon message={t('usage.agents.cliMissing')} />
            )}

            {notice && <p className="usage-agents-notice">{notice}</p>}
            {actionError && <p className="usage-agents-danger">{actionError}</p>}

            <div className="usage-agents-list">
              {providers.length === 0 ? (
                <p className="usage-agents-muted usage-agents-no-match">
                  {t('usage.agents.noMatch')}
                </p>
              ) : (
                providers.map((provider) => (
                  <AgentProviderCard
                    key={provider.id}
                    agent={agent}
                    provider={provider}
                    expanded={expanded.has(provider.id)}
                    onToggle={() => toggle(provider.id)}
                    onEdit={() => setDrawer({ open: true, provider })}
                    onDelete={() => void removeProvider(provider)}
                  />
                ))
              )}
            </div>
          </div>
        ) : (
          actionError && <p className="usage-agents-danger">{actionError}</p>
        )}

        <AgentProviderDrawer
          agent={agent}
          open={drawer.open}
          provider={drawer.provider}
          protocols={protocols}
          supportsEnabled={agent === 'mcode'}
          onSave={handleSave}
          onClose={() => setDrawer({ open: false, provider: undefined })}
        />
      </div>
    </div>
  )
}

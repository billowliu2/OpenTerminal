import { useState } from 'react'
import { Button, Popconfirm, Tag, Tooltip } from 'antd'
import {
  CheckCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  LoadingOutlined,
  ApiOutlined,
  RightOutlined
} from '@ant-design/icons'

import { t } from '@shared/i18n'
import type { AgentId, AgentModel, AgentProvider } from '@shared/usage/agentConfig'

export interface AgentProviderCardProps {
  agent: AgentId
  provider: AgentProvider
  expanded: boolean
  onToggle: () => void
  onEdit: () => void
  onDelete: () => void
}

/** 一个模型最近一次探测的结果，按 alias 存 */
type TestState =
  | { phase: 'testing' }
  | { phase: 'ok' }
  | { phase: 'fail'; status?: number; message: string; timeout: boolean }

/** 展开区里的一个标签值行 */
function Field({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="usage-agents-card-field">
      <span className="usage-agents-card-field-label">{label}</span>
      <div className="usage-agents-card-field-value">{children}</div>
    </div>
  )
}

/** 档位阶梯的纯文本，用于单元格 title */
function effortList(model: AgentModel): string {
  return model.supportEfforts.length === 0 ? '—' : model.supportEfforts.join('/')
}

/**
 * 一个 provider 的折叠摘要 + 展开细节。
 *
 * 凭据从不属于页面加载的载荷：它按 provider 单独取，在点「显示」的那次调用里
 * 取，眼睛一合上就丢掉。这样明文在用户主动要看之前不会进入渲染层的状态树 ——
 * 也不会进 React devtools 快照。
 */
export function AgentProviderCard({
  agent,
  provider,
  expanded,
  onToggle,
  onEdit,
  onDelete
}: AgentProviderCardProps): React.JSX.Element {
  const [revealed, setRevealed] = useState<string | null>(null)
  const [revealError, setRevealError] = useState(false)
  const [tests, setTests] = useState<Record<string, TestState>>({})

  /**
   * 用一个最小真实请求探测模型。
   *
   * 发出的是 wire 名（`model.model`），不是别名 —— kimi 里路由改写过的别名与
   * 上游真正的名字常常不同。结果留在组件状态：它描述这一刻，不是文件内容。
   */
  const runTest = async (model: AgentModel): Promise<void> => {
    const api = window.api
    if (!api?.agentConfigTestModel) return
    setTests((prev) => ({ ...prev, [model.alias]: { phase: 'testing' } }))
    try {
      const result = await api.agentConfigTestModel(agent, provider.id, model.model)
      setTests((prev) => ({
        ...prev,
        [model.alias]: result.ok
          ? { phase: 'ok' }
          : {
              phase: 'fail',
              status: result.status,
              message: result.message ?? '',
              timeout: (result.message ?? '').includes('no response within')
            }
      }))
    } catch (e) {
      setTests((prev) => ({
        ...prev,
        [model.alias]: {
          phase: 'fail',
          message: e instanceof Error ? e.message : String(e),
          timeout: false
        }
      }))
    }
  }

  const editable = !provider.readOnly

  const testGlyph = (model: AgentModel): React.ReactNode => {
    const state = tests[model.alias]
    if (state?.phase === 'testing') return <LoadingOutlined />
    if (state?.phase === 'ok') return <CheckCircleOutlined className="is-ok" />
    if (state?.phase === 'fail') return <ExclamationCircleOutlined className="is-danger" />
    // 插头读作「连通性」；链接图标会暗示打开 URL，播放三角又说「运行」，都更含糊。
    return <ApiOutlined />
  }

  /**
   * 探测结果旁的短状态文字 —— 没跑过时为空。
   *
   * 刻意简短：网关爱在错误体里回整段话（有时还有支持链接），内联打印会毁掉表格。
   * 一个状态码足以区分密钥错、路径错和超时。
   */
  const testText = (model: AgentModel): string => {
    const state = tests[model.alias]
    if (state?.phase === 'ok') return t('usage.agents.testSuccess')
    if (state?.phase !== 'fail') return ''
    if (state.timeout) return t('usage.agents.testTimeout')
    if (state.status) return String(state.status)
    return t('usage.agents.testFailed')
  }

  const toggleReveal = async (): Promise<void> => {
    if (revealed !== null) {
      setRevealed(null)
      return
    }
    setRevealError(false)
    const api = window.api
    if (!api?.agentConfigReveal) return
    const result = await api.agentConfigReveal(agent, provider.id)
    if (result.ok && result.key) setRevealed(result.key)
    else setRevealError(true)
  }

  const keyText = revealed ?? provider.maskedKey ?? t('usage.agents.keyUnset')

  return (
    <div className="usage-agents-card">
      <button
        type="button"
        className="usage-agents-card-head"
        data-provider-card={provider.id}
        onClick={onToggle}
        aria-expanded={expanded}
      >
        <RightOutlined className={expanded ? 'usage-agents-chevron is-open' : 'usage-agents-chevron'} />
        <div className="usage-agents-card-title">
          <div className="usage-agents-card-name-row">
            <span className="usage-agents-card-name">{provider.name}</span>
            {provider.protocol && (
              <span className="usage-agents-protocol">{provider.protocol}</span>
            )}
            {provider.readOnly && <Tag>{t('usage.agents.builtinBadge')}</Tag>}
            {provider.readOnlyReason && !provider.readOnly && (
              <Tag>{t('usage.agents.migratedBadge')}</Tag>
            )}
            {provider.enabled === false && <Tag>{t('usage.agents.disabledBadge')}</Tag>}
          </div>
          <div className="usage-agents-card-url">
            {provider.baseUrl ?? t('usage.agents.baseUrlUnset')}
          </div>
        </div>
        <span className="usage-agents-card-count">{provider.models.length}</span>
      </button>

      {expanded && (
        <div className="usage-agents-card-body">
          {provider.readOnlyReason && (
            <p className="usage-agents-note">{provider.readOnlyReason}</p>
          )}

          <Field label={t('usage.agents.baseUrl')}>
            <span className="usage-agents-mono">
              {provider.baseUrl ?? t('usage.agents.baseUrlUnset')}
            </span>
          </Field>

          <Field label={t('usage.agents.apiKey')}>
            {provider.hasKey || revealed ? (
              <div className="usage-agents-key-row">
                <span className="usage-agents-mono usage-agents-key">
                  {revealError ? (
                    <span className="usage-agents-danger">{t('usage.agents.revealFailed')}</span>
                  ) : (
                    keyText
                  )}
                </span>
                {provider.hasKey && (
                  <Tooltip title={revealed ? t('usage.agents.hide') : t('usage.agents.show')}>
                    <Button
                      type="text"
                      size="small"
                      aria-label={revealed ? t('usage.agents.hide') : t('usage.agents.show')}
                      icon={revealed ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                      onClick={() => void toggleReveal()}
                    />
                  </Tooltip>
                )}
              </div>
            ) : provider.maskedKey ? (
              // 配置命名了凭据但变量未设置 —— 按名字展示仍然有用，「未设置」单独
              // 出现则隐藏了缺的是哪个变量。
              <span className="usage-agents-mono">
                {provider.maskedKey}
                <span className="usage-agents-muted"> · {t('usage.agents.keyUnset')}</span>
              </span>
            ) : (
              <span className="usage-agents-muted">{t('usage.agents.keyUnset')}</span>
            )}
          </Field>

          <div className="usage-agents-models">
            <div className="usage-agents-models-head">
              <span className="usage-agents-field-label">{t('usage.agents.models')}</span>
              {editable && (
                <div className="usage-agents-row-actions">
                  <Button
                    type="text"
                    size="small"
                    icon={<EditOutlined />}
                    onClick={onEdit}
                  >
                    {t('usage.agents.edit')}
                  </Button>
                  <Popconfirm
                    title={t('usage.agents.deleteTitle')}
                    description={t('usage.agents.deleteHint')}
                    okText={t('usage.agents.delete')}
                    cancelText={t('usage.agents.cancel')}
                    okButtonProps={{ danger: true }}
                    onConfirm={onDelete}
                  >
                    <Button type="text" size="small" danger icon={<DeleteOutlined />}>
                      {t('usage.agents.delete')}
                    </Button>
                  </Popconfirm>
                </div>
              )}
            </div>

            {provider.models.length === 0 ? (
              <p className="usage-agents-muted">{t('usage.agents.noModels')}</p>
            ) : (
              <div className="usage-agents-table-wrap">
                <table className="usage-agents-model-table">
                  <thead>
                    <tr>
                      <th>{t('usage.agents.modelId')}</th>
                      <th>{t('usage.agents.modelName')}</th>
                      <th className="is-num">{t('usage.agents.contextLimit')}</th>
                      <th className="is-num">{t('usage.agents.outputLimit')}</th>
                      <th>{t('usage.agents.efforts')}</th>
                      <th className="is-center">{t('usage.agents.testModel')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {provider.models.map((model) => (
                      <tr key={model.alias}>
                        <td className="usage-agents-mono" title={model.id}>
                          {model.id}
                        </td>
                        <td title={model.displayName}>{model.displayName}</td>
                        <td className="is-num">
                          {model.contextLimit?.toLocaleString() ?? '—'}
                        </td>
                        <td className="is-num">{model.outputLimit?.toLocaleString() ?? '—'}</td>
                        <td title={effortList(model)}>
                          {model.supportEfforts.length === 0
                            ? '—'
                            : model.supportEfforts.join('/')}
                        </td>
                        <td className="is-center">
                          <div className="usage-agents-test-cell">
                            <Tooltip title={`${t('usage.agents.testModel')}: ${model.id}`}>
                              <Button
                                type="text"
                                size="small"
                                data-test-model={model.alias}
                                aria-label={`${t('usage.agents.testModel')}: ${model.id}`}
                                disabled={tests[model.alias]?.phase === 'testing'}
                                onClick={() => void runTest(model)}
                                icon={testGlyph(model)}
                              />
                            </Tooltip>
                            {testText(model) !== '' && (
                              <span
                                className={
                                  tests[model.alias]?.phase === 'ok'
                                    ? 'usage-agents-test-text is-ok'
                                    : 'usage-agents-test-text is-danger'
                                }
                              >
                                {testText(model)}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

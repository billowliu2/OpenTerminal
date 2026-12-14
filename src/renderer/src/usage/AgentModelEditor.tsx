import { Button, Checkbox, Input, Select, Tooltip } from 'antd'
import { DownOutlined, RightOutlined, DeleteOutlined } from '@ant-design/icons'

import { t } from '@shared/i18n'
import {
  EFFORT_LEVELS,
  MODEL_MODALITIES,
  orderEfforts
} from '@shared/usage/agentConfig'

/** 一个模型的可编辑草稿；数字字段用字符串，输入不受限 */
export interface AgentModelDraft {
  id: string
  /**
   * 该模型加载时的 id。用户重命名后与 `id` 不同 —— 写入路径需要它来移动记录，
   * 而不是删一个再建一个。
   */
  originalId: string
  /** 上游 wire 名；与 id 不同时只在改动后写回 */
  model: string
  displayName: string
  /** 以文本保存：空串表示「保留已存值」 */
  contextLimit: string
  outputLimit: string
  inputModalities: string[]
  capabilities: string[]
  supportEfforts: string[]
  defaultEffort: string
  offEffort: string
  /** true = 文件里已存在的模型（id 即键，但仍可通过 originalId 移动） */
  persisted: boolean
  /** 参数面板的展开状态 */
  expanded: boolean
}

/** 以复选框提供的行为标记；模态标记另有一组 */
const BEHAVIOURS = ['tool_use', 'thinking', 'always_thinking'] as const

/** 除模型已声明的档位之外，附加提供的档位 */
function effortOptions(current: string[]): string[] {
  const set = new Set<string>([...EFFORT_LEVELS, ...current])
  // 规范顺序，让复选框（以及它们添加的档位）与存储里碰巧的顺序无关。
  return orderEfforts([...set])
}

export interface AgentModelEditorProps {
  draft: AgentModelDraft
  onChange: (patch: Partial<AgentModelDraft>) => void
  onRemove: () => void
  /** 从文件加载的原始模型（用于保留已存的关闭档位） */
  original?: { offEffort?: string }
}

/**
 * 模型列表的一行，参数面板藏在展开区后面。
 *
 * 「已存在 / 新建」的区分很重要：既有模型的 id 是它在配置文件里的键，改它等于
 * 删除一个模型再新建一个 —— 所以字段可编辑但标出「将重命名」，由 originalId
 * 携带旧键，让写入路径执行移动；其余参数始终可编辑。
 */
export function AgentModelEditor({
  draft,
  onChange,
  onRemove,
  original
}: AgentModelEditorProps): React.JSX.Element {
  const expanded = draft.expanded

  const modalityLabel = (modality: string): string => {
    switch (modality) {
      case 'text':
        return t('usage.agents.modalityText')
      case 'image':
        return t('usage.agents.modalityImage')
      case 'video':
        return t('usage.agents.modalityVideo')
      case 'audio':
        return t('usage.agents.modalityAudio')
      case 'pdf':
        return t('usage.agents.modalityPdf')
      default:
        return modality
    }
  }

  const behaviourLabel = (behaviour: string): string => {
    switch (behaviour) {
      case 'tool_use':
        return t('usage.agents.behaviourToolUse')
      case 'thinking':
        return t('usage.agents.behaviourThinking')
      case 'always_thinking':
        return t('usage.agents.behaviourAlwaysThinking')
      default:
        return behaviour
    }
  }

  const toggleIn = (list: string[], value: string, on: boolean): string[] =>
    on ? [...list, value] : list.filter((v) => v !== value)

  const renamed = draft.persisted && draft.originalId !== '' && draft.originalId !== draft.id

  return (
    <div className="usage-agents-model-editor">
      <div className="usage-agents-model-row">
        <Button
          type="text"
          size="small"
          aria-expanded={expanded}
          aria-label={expanded ? t('usage.agents.collapseModel') : t('usage.agents.expandModel')}
          icon={expanded ? <DownOutlined /> : <RightOutlined />}
          onClick={() => onChange({ expanded: !expanded })}
        />
        <Input
          size="small"
          value={draft.id}
          onChange={(e) => onChange({ id: e.target.value })}
          placeholder={t('usage.agents.modelIdPlaceholder')}
          spellCheck={false}
          title={renamed ? `${t('usage.agents.modelRenamed')}: ${draft.originalId}` : undefined}
          className={renamed ? 'usage-agents-input is-changed' : 'usage-agents-input'}
          style={{ flex: '1.4 1 0', minWidth: 0 }}
        />
        <Input
          size="small"
          value={draft.displayName}
          onChange={(e) => onChange({ displayName: e.target.value })}
          placeholder={t('usage.agents.modelNamePlaceholder')}
          className="usage-agents-input"
          style={{ flex: '1 1 0', minWidth: 0 }}
        />
        <span className="usage-agents-model-limits">
          {draft.contextLimit || '—'} / {draft.outputLimit || '—'}
        </span>
        <Tooltip title={t('usage.agents.removeModel')}>
          <Button
            type="text"
            size="small"
            danger
            aria-label={t('usage.agents.removeModel')}
            icon={<DeleteOutlined />}
            onClick={onRemove}
          />
        </Tooltip>
      </div>

      {expanded && (
        <div className="usage-agents-model-params" data-model-params={draft.id}>
          <div className="usage-agents-field-row">
            <label className="usage-agents-field">
              <span className="usage-agents-field-label">{t('usage.agents.contextLimit')}</span>
              <Input
                size="small"
                inputMode="numeric"
                value={draft.contextLimit}
                onChange={(e) =>
                  onChange({ contextLimit: e.target.value.replace(/[^0-9]/g, '') })
                }
                placeholder="—"
                className="usage-agents-input"
              />
            </label>
            <label className="usage-agents-field">
              <span className="usage-agents-field-label">{t('usage.agents.outputLimit')}</span>
              <Input
                size="small"
                inputMode="numeric"
                value={draft.outputLimit}
                onChange={(e) => onChange({ outputLimit: e.target.value.replace(/[^0-9]/g, '') })}
                placeholder="—"
                className="usage-agents-input"
              />
            </label>
          </div>
          <p className="usage-agents-hint">{t('usage.agents.limitHint')}</p>

          <label className="usage-agents-field">
            <span className="usage-agents-field-label">{t('usage.agents.wireModel')}</span>
            <Input
              size="small"
              value={draft.model}
              onChange={(e) => onChange({ model: e.target.value })}
              placeholder={draft.id || t('usage.agents.modelIdPlaceholder')}
              spellCheck={false}
              className="usage-agents-input usage-agents-mono"
            />
          </label>
          <p className="usage-agents-hint">{t('usage.agents.wireModelHint')}</p>

          <div className="usage-agents-check-group">
            <span className="usage-agents-field-label">{t('usage.agents.inputModalities')}</span>
            <div className="usage-agents-checks">
              {MODEL_MODALITIES.map((modality) => (
                <Checkbox
                  key={modality}
                  checked={draft.inputModalities.includes(modality)}
                  // 文本输入是格式本身隐含的；允许移除只会产出 agent 忽略的配置。
                  disabled={modality === 'text'}
                  onChange={(e) =>
                    onChange({
                      inputModalities: toggleIn(draft.inputModalities, modality, e.target.checked)
                    })
                  }
                >
                  {modalityLabel(modality)}
                </Checkbox>
              ))}
            </div>
          </div>

          <div className="usage-agents-check-group">
            <span className="usage-agents-field-label">{t('usage.agents.behaviour')}</span>
            <div className="usage-agents-checks">
              {BEHAVIOURS.map((behaviour) => (
                <Checkbox
                  key={behaviour}
                  checked={draft.capabilities.includes(behaviour)}
                  onChange={(e) =>
                    onChange({
                      capabilities: toggleIn(draft.capabilities, behaviour, e.target.checked)
                    })
                  }
                >
                  {behaviourLabel(behaviour)}
                </Checkbox>
              ))}
            </div>
          </div>

          <div className="usage-agents-check-group">
            <span className="usage-agents-field-label">{t('usage.agents.effortLevels')}</span>
            <div className="usage-agents-checks">
              {effortOptions(draft.supportEfforts).map((level) => (
                <Checkbox
                  key={level}
                  checked={draft.supportEfforts.includes(level)}
                  onChange={(e) => {
                    // 强度顺序，不是点击顺序：agent 按这个序列存储并渲染阶梯。
                    const supportEfforts = orderEfforts(
                      toggleIn(draft.supportEfforts, level, e.target.checked)
                    )
                    // 已不可选的默认档位会被 agent 在请求时拒绝，跟着一起丢掉。
                    const defaultEffort = supportEfforts.includes(draft.defaultEffort)
                      ? draft.defaultEffort
                      : ''
                    onChange({ supportEfforts, defaultEffort })
                  }}
                >
                  {level}
                </Checkbox>
              ))}
            </div>
          </div>

          <label className="usage-agents-field usage-agents-effort-select">
            <span className="usage-agents-field-label">{t('usage.agents.effortDefault')}</span>
            <Select
              size="small"
              value={draft.defaultEffort}
              onChange={(value) => onChange({ defaultEffort: value })}
              options={[
                { value: '', label: t('usage.agents.effortUnset') },
                ...draft.supportEfforts.map((level) => ({ value: level, label: level }))
              ]}
            />
          </label>

          <label className="usage-agents-field usage-agents-effort-select">
            <span className="usage-agents-field-label">{t('usage.agents.effortOff')}</span>
            <Select
              size="small"
              value={draft.offEffort}
              onChange={(value) => onChange({ offEffort: value })}
              options={[
                { value: '', label: t('usage.agents.effortUnset') },
                ...effortOptions([
                  ...draft.supportEfforts,
                  ...(original?.offEffort ? [original.offEffort] : [])
                ]).map((level) => ({ value: level, label: level }))
              ]}
            />
          </label>
        </div>
      )}
    </div>
  )
}

import { useEffect, useRef, useState } from 'react'
import { Dropdown } from 'antd'
import type { MenuProps } from 'antd'
import type { IDockviewPanelHeaderProps } from 'dockview-react'

import { useSettingsStore } from '@renderer/settings/store'
import { DEFAULT_LANGUAGE, tFor } from '@shared/i18n'
import { LaunchAgentMark } from '../usage/logos'
import type { AgentChatParams } from './agentChatViewModel'
import { requestCloseTargets } from './tabCloseConfirmStore'

export type AgentChatTabProps = IDockviewPanelHeaderProps<AgentChatParams>

/**
 * Custom tab renderer for native agent chat panels: same shell and context menu
 * as TerminalTab (关闭 / 关闭其他 / 关闭右侧), with the agent's brand mark on the
 * left. Closing the chat tab itself never prompts (the conversation is resumable
 * from its persisted providerSessionId), while 关闭其他 / 关闭右侧 share the
 * workspace close gate so terminal siblings still honour their confirm setting.
 */
export function AgentChatTab({ api, params }: AgentChatTabProps): React.JSX.Element {
  const [title, setTitle] = useState<string | undefined>(api.title)
  const [, forceMenuRefresh] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)

  // dockview renders tab components from its own slot, outside the
  // App→Workspace tree, so the language is subscribed here and passed to tFor.
  const language = useSettingsStore((s) => s.settings.system.language ?? DEFAULT_LANGUAGE)

  const agentId = params?.agentId ?? 'kimi'
  const tooltip = title ?? tFor(language, 'workspace.chat.tabTitle', { agent: agentId })

  useEffect(() => {
    const disposable = api.onDidTitleChange((event) => {
      setTitle(event.title)
    })
    return () => disposable.dispose()
  }, [api])

  type TabPanel = (typeof api.group.panels)[number]
  const selfPanel = (): TabPanel | undefined => api.group.panels.find((p) => p.api === api)

  const panelIndex = api.group.panels.findIndex((p) => p.api === api)
  const groupSize = api.group.panels.length

  // Delete/Backspace closes the focused tab (dockview listens on the tab list
  // in the bubble phase). Chat tabs themselves need no confirmation, and the
  // shared gate lets a chat-only close through immediately. Attached to the
  // document because dragging a tab into another group re-parents the DOM
  // without re-mounting this component.
  useEffect(() => {
    const doc = rootRef.current?.ownerDocument ?? document
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') return
      const shell = rootRef.current?.closest('.dv-tab')
      if (!shell || event.target !== shell) return
      if (!shell.closest('.dv-tabs-container')) return
      const self = selfPanel()
      if (!self) return
      event.preventDefault()
      event.stopPropagation()
      requestCloseTargets([self])
    }
    doc.addEventListener('keydown', onKeyDown, true)
    return () => doc.removeEventListener('keydown', onKeyDown, true)
  }, [api])

  const menu: MenuProps = {
    items: [
      { key: 'close', label: tFor(language, 'common.close') },
      { key: 'closeOthers', label: tFor(language, 'workspace.tab.closeOthers'), disabled: groupSize <= 1 },
      {
        key: 'closeRight',
        label: tFor(language, 'workspace.tab.closeRight'),
        disabled: panelIndex === -1 || panelIndex === groupSize - 1
      }
    ],
    onClick: ({ key }) => {
      const self = selfPanel()
      if (!self) return
      const siblings = [...api.group.panels]
      if (key === 'close') {
        requestCloseTargets([self])
      } else if (key === 'closeOthers') {
        requestCloseTargets(siblings.filter((sibling) => sibling.api !== api))
      } else if (key === 'closeRight') {
        requestCloseTargets(siblings.slice(siblings.indexOf(self) + 1))
      }
    }
  }

  return (
    <Dropdown
      menu={menu}
      trigger={['contextMenu']}
      onOpenChange={(open) => {
        if (open) forceMenuRefresh((tick) => tick + 1)
      }}
    >
      <div ref={rootRef} className="workspace-chat-tab" title={tooltip}>
        <LaunchAgentMark agentId={agentId} name={agentId} size={14} className="workspace-chat-tab-icon" />
        <span className="workspace-terminal-tab-title">{title}</span>
        <button
          type="button"
          className="workspace-terminal-tab-close"
          aria-label={tFor(language, 'common.close')}
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            const self = selfPanel()
            if (self) requestCloseTargets([self])
          }}
        >
          <CloseGlyph />
        </button>
      </div>
    </Dropdown>
  )
}

function CloseGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

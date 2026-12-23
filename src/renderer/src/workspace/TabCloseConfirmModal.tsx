import { Modal } from 'antd'

import { useSettingsStore } from '@renderer/settings/store'
import { DEFAULT_LANGUAGE, tFor } from '@shared/i18n'
import { useTabCloseConfirmStore } from './tabCloseConfirmStore'

/**
 * Single shared confirmation dialog for user-initiated closes that include
 * terminal panels. Mounted once in Workspace so a batch close (or a close
 * initiated from a neighbouring chat tab) never stacks multiple modals.
 */
export function TabCloseConfirmModal(): React.JSX.Element {
  const pending = useTabCloseConfirmStore((s) => s.pending)
  const cancel = useTabCloseConfirmStore((s) => s.cancel)
  const confirm = useTabCloseConfirmStore((s) => s.confirm)
  const language = useSettingsStore((s) => s.settings.system.language ?? DEFAULT_LANGUAGE)

  return (
    <Modal
      open={pending !== null}
      title={tFor(language, 'workspace.tab.closeConfirmTitle')}
      okText={tFor(language, 'workspace.tab.closeConfirmOk')}
      okButtonProps={{ danger: true }}
      cancelText={tFor(language, 'common.cancel')}
      maskClosable={false}
      onOk={confirm}
      onCancel={cancel}
    >
      {pending && pending.length === 1
        ? tFor(language, 'workspace.tab.closeConfirmOne', { title: pending[0].title ?? '' })
        : tFor(language, 'workspace.tab.closeConfirmMany', { count: pending?.length ?? 0 })}
    </Modal>
  )
}

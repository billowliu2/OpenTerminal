export interface CloseTargetLike {
  params?: unknown
  group?: { panels: readonly unknown[] }
  api: { close(): void }
  title?: string
}

export interface TerminalCloseConfirmFlags {
  confirmTabClose: boolean
  confirmSshTabClose: boolean
}

export function isChatTabTarget(target: CloseTargetLike): boolean {
  const chatId = (target.params as { chatId?: unknown } | undefined)?.chatId
  return typeof chatId === 'string' && chatId.length > 0
}

export function needsTabCloseConfirm(target: CloseTargetLike, flags: TerminalCloseConfirmFlags): boolean {
  if (isChatTabTarget(target)) return false
  const kind = (target.params as { sessionKind?: unknown } | undefined)?.sessionKind
  if (kind === 'ssh') return flags.confirmSshTabClose === true
  if (kind === 'local' || kind === undefined) return flags.confirmTabClose === true
  return false
}

export function panelsNeedingCloseConfirm(
  targets: readonly CloseTargetLike[],
  flags: TerminalCloseConfirmFlags
): CloseTargetLike[] {
  return targets.filter((target) => needsTabCloseConfirm(target, flags))
}

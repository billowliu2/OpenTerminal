/**
 * 新建终端面板的落位（placement）纯逻辑。
 *
 * 零运行时 import —— tests/workspace-launcher.mjs 经 Node 原生类型剥离直连本文件。
 *
 * 启动器把三种落位请求交给 `addTerminal(placement, launch?)`：
 *   - group：某组标签栏的「＋」，新面板落在该组内（`direction: 'within'`）
 *   - split：布局菜单的「分屏」，新面板参照活动面板向右/向下分屏
 *   - default：空态按钮 / IconRail「＋」，dockview 自己决定落点
 *
 * 引用（组 id / 面板 id）可能已经失效（用户先关了那个面板再点启动器、布局被模板替换等），
 * 这时安全回退为 default，而不是抛出或把面板丢到不存在的位置。
 */

export type SplitDirection = 'right' | 'below'

export type NewTerminalPlacement =
  | { kind: 'group'; groupId: string }
  | { kind: 'split'; referencePanelId: string; direction: SplitDirection }
  | { kind: 'default' }

/** dockview `addPanel` 的 position 形状（渲染层最小结构，便于纯测试）。 */
export interface PlacementPosition {
  referenceGroup?: string
  referencePanel?: string
  direction: 'within' | SplitDirection
}

/** 当前 dockview 每个选项（id）是否还存在。 */
export interface PlacementRefs {
  hasGroup?: (groupId: string) => boolean
  hasPanel?: (panelId: string) => boolean
}

/**
 * 把落位请求翻译成 dockview 的 `position`；引用失效时返回 `undefined`（= default）。
 *
 * 注意：`undefined` 是「不传 position」，而 group 的 `{ referenceGroup, direction: 'within' }`
 * 与 split 的 `{ referencePanel, direction }` 都是合法对象。
 */
export function positionForPlacement(
  placement: NewTerminalPlacement | undefined,
  refs: PlacementRefs = {}
): PlacementPosition | undefined {
  if (!placement || placement.kind === 'default') return undefined
  if (placement.kind === 'group') {
    if (!placement.groupId) return undefined
    if (refs.hasGroup && !refs.hasGroup(placement.groupId)) return undefined
    return { referenceGroup: placement.groupId, direction: 'within' }
  }
  if (placement.kind === 'split') {
    if (!placement.referencePanelId) return undefined
    if (refs.hasPanel && !refs.hasPanel(placement.referencePanelId)) return undefined
    return { referencePanel: placement.referencePanelId, direction: placement.direction }
  }
  return undefined
}

/** 从 dockview api 取一个最小引用查询对象（真实 api 满足结构）。 */
export function refsFromDockview(api: {
  getGroup?: (id: string) => unknown
  getPanel?: (id: string) => unknown
} | undefined): PlacementRefs {
  if (!api) return {}
  return {
    hasGroup: (id: string): boolean => {
      if (typeof api.getGroup !== 'function') return true
      try {
        return Boolean(api.getGroup(id))
      } catch {
        return false
      }
    },
    hasPanel: (id: string): boolean => {
      if (typeof api.getPanel !== 'function') return true
      try {
        return Boolean(api.getPanel(id))
      } catch {
        return false
      }
    }
  }
}

/** 快照恢复时参与去重判定的面板标题。 */
export interface TitleEntry {
  id: string
  title: string
}

/**
 * 计算恢复快照后需要重命名的重复自动编号标题（id → 新标题）。
 *
 * 只处理「可反解为自动编号」的标题（已过 retitleAutoPanels，即当前语言写法）；
 * 用户自定义标题与智能体标题（如 "Claude"）不参与 seen 集合，也不改写——两个同名
 * 智能体面板应各自保留 "Claude"，不能被改成 "终端 2"。旧的自动标题去重语义保持不变：
 * 第一个保留，后续重复者取最低空闲编号。零 import，`autoNumber` / `nextTitle` 由调用方注入。
 */
export function planAutoTitleDedupe(
  entries: Iterable<TitleEntry>,
  autoNumber: (title: string) => number | undefined,
  nextTitle: (used: ReadonlySet<string>) => string
): Map<string, string> {
  const seen = new Set<string>()
  const renames = new Map<string, string>()
  for (const entry of entries) {
    const title = entry.title
    if (!title) continue
    if (autoNumber(title) === undefined) continue
    if (entry.id && seen.has(title)) {
      const fresh = nextTitle(seen)
      renames.set(entry.id, fresh)
      seen.add(fresh)
    } else {
      seen.add(title)
    }
  }
  return renames
}

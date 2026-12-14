/**
 * M6.1 workspace mode: local terminal vs SSH server vs plans (usage) ——
 * 三组面板互不混排。
 *
 * 单一事实源：`workspaceModeStore` 从这里 import 类型并 re-export，渲染层只认这一处。
 *
 * `usage`（套餐工作区）不是 dockview，而是一个普通的 React 页面：它没有面板、
 * 没有 active panel，因此凡是按模式取 dockview api 的地方都必须对它返回 undefined。
 */
export type WorkspaceMode = 'terminal' | 'ssh' | 'usage'

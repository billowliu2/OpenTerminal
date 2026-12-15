import type { ProviderDef, UsageLocale, UsageProviderMeta } from '../../../shared/usage'
import { opencode } from './opencode'
import { zai, zhipu } from './zhipu'
import { kimi, kimiIntl } from './kimi'
import { deepseek } from './deepseek'
import { siliconflow, siliconflowIntl } from './siliconflow'
import { openrouter } from './openrouter'
import { minimax, minimaxIntl } from './minimax'
import { volcengine } from './volcengine'
import { stepfun } from './stepfun'
import { novita } from './novita'
import { commandcode } from './commandcode'
import { ollamaCloud } from './ollama-cloud'
import { cursor } from './cursor'
import { copilot } from './copilot'
import { warp } from './warp'
import { newapi } from './newapi'
import { sub2api } from './sub2api'

/** 新增 provider：写一个适配器文件并在这里登记（顺序即 UI 顺序） */
export const PROVIDERS: ProviderDef[] = [
  opencode,
  zhipu,
  zai,
  kimi,
  kimiIntl,
  deepseek,
  siliconflow,
  siliconflowIntl,
  openrouter,
  minimax,
  minimaxIntl,
  volcengine,
  stepfun,
  novita,
  commandcode,
  ollamaCloud,
  cursor,
  copilot,
  warp,
  newapi,
  sub2api
]

export function getProvider(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id)
}

/** 按用户实际扫读的显示名排序（选择器 / 网格用）。 */
export function providersByName(): ProviderDef[] {
  return [...PROVIDERS].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 渲染层可见的元数据。taglineKey / regions 原样下发，文案由渲染层按当前
 * 语言 t() —— 主进程不渲染界面，也不该替界面选语言。
 */
export function getProviderMeta(_locale: UsageLocale = 'zh-CN'): UsageProviderMeta[] {
  return PROVIDERS.map((def) => ({
    id: def.id,
    name: def.name,
    regions: def.regions?.map((r) => ({ ...r })),
    docsUrl: def.docsUrl,
    keyUrl: def.keyUrl,
    taglineKey: def.taglineKey,
    logo: def.logo,
    requiresBaseUrl: def.requiresBaseUrl,
    requiresUserId: def.requiresUserId,
    supportsCurrencyOverride: def.supportsCurrencyOverride
  }))
}

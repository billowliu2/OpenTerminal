/**
 * 本地补齐读取器的公共部分。
 *
 * 每个读取器都产出与 `tokscale graph` 同形的 `{ meta, contributions[] }`，
 * 由主进程用 `mergeGraphPayloads` 并进扫描结果。这里只放纯函数：日期键、
 * 宽松 JSON 取值，以及把扁平记录折成逐日贡献的 `buildGraphPayload`。
 */

export interface LocalUsageRecord {
  /** 归属的客户端行（必须是 AGENT_CLIENTS 里的 id） */
  client: string
  /** 本地日历日 YYYY-MM-DD */
  date: string
  modelId: string
  providerId: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 本地记录的成本（美元）；没有就是 0（主进程会按价目表补价） */
  cost?: number
  messages?: number
  /** credits 计费的网关（Qoder 国际版） */
  credits?: number
}

export interface GraphClientEntry {
  client: string
  modelId: string
  providerId: string
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }
  cost: number
  messages: number
  credits: number
}

export interface GraphContribution {
  date: string
  totals: { tokens: number; cost: number; messages: number; credits: number }
  tokenBreakdown: { input: number; output: number; cacheRead: number; cacheWrite: number }
  clients: GraphClientEntry[]
  intensity: number
  activeTimeMs: number
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 第一个是数字的候选字段（不同布局的计数口径不同） */
export function numFrom(rec: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const value = rec[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return 0
}

/** 本地日历日 YYYY-MM-DD（与 `tokscale graph` 的 date 字段同口径） */
export function localDay(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => `${n}`.padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 微单位取整（与 graph 的成本口径一致，保证日合计等于各行之和） */
function micro(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

/**
 * 把扁平记录折成 `tokscale graph` 形状的 payload。
 *
 * 分片键含 client / provider / model：多个客户端会调用同名模型，供应商不同
 * 也要分行。`totals` 由同一批条目累加，所以渲染层「未分类差额 = 总量 −
 * Σ条目」恒为 0。没有时钟的读取器（DSH、Cindy）`activeTimeMs` 记 0 ——
 * 伪造时长会污染 tok/s 口径。
 */
export function buildGraphPayload(records: LocalUsageRecord[]): unknown {
  const days = new Map<string, Map<string, GraphClientEntry>>()
  for (const record of records) {
    let slices = days.get(record.date)
    if (!slices) {
      slices = new Map()
      days.set(record.date, slices)
    }
    const key = `${record.client}\u0000${record.providerId}\u0000${record.modelId}`
    const hit =
      slices.get(key) ??
      ({
        client: record.client,
        modelId: record.modelId,
        providerId: record.providerId,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        cost: 0,
        messages: 0,
        credits: 0
      } satisfies GraphClientEntry)
    hit.tokens.input += record.input
    hit.tokens.output += record.output
    hit.tokens.cacheRead += record.cacheRead
    hit.tokens.cacheWrite += record.cacheWrite
    hit.cost += record.cost ?? 0
    hit.messages += record.messages ?? 1
    hit.credits += record.credits ?? 0
    slices.set(key, hit)
  }

  const contributions: GraphContribution[] = [...days.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, slices]) => {
      const totals = { tokens: 0, cost: 0, messages: 0, credits: 0 }
      const tokenBreakdown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      const clients = [...slices.values()].map((slice) => {
        const total =
          slice.tokens.input + slice.tokens.output + slice.tokens.cacheRead + slice.tokens.cacheWrite
        totals.tokens += total
        totals.messages += slice.messages
        totals.credits += micro(slice.credits)
        totals.cost += micro(slice.cost)
        tokenBreakdown.input += slice.tokens.input
        tokenBreakdown.output += slice.tokens.output
        tokenBreakdown.cacheRead += slice.tokens.cacheRead
        tokenBreakdown.cacheWrite += slice.tokens.cacheWrite
        return {
          client: slice.client,
          modelId: slice.modelId,
          providerId: slice.providerId,
          tokens: { ...slice.tokens },
          cost: micro(slice.cost),
          messages: slice.messages,
          credits: micro(slice.credits)
        }
      })
      return { date, totals, tokenBreakdown, clients, intensity: 0, activeTimeMs: 0 }
    })

  return { meta: null, contributions }
}

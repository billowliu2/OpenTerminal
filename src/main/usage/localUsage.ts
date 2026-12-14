/**
 * 本机编码智能体用量扫描（P6，主进程）。
 *
 * 重活由 tokscale CLI 完成：一次 `tokscale graph` 返回逐日贡献（token / cost /
 * messages + 客户端与模型明细），渲染层据此聚合出今日 / 本月 / 累计与趋势序列。
 *
 * 韧性（tokscale 是上游二进制，我们不能改它）：
 * 1. 全量扫描失败时按客户端逐个重扫，把健康的合并起来 —— 某一份坏会话集不该让
 *    整个本地面板归零。
 * 2. tokscale 没有读取器（或读取器覆盖的是别的存储）的客户端由主进程自己读
 *    （`./local/*`），逐项独立 try/catch，单家失败不影响其他。
 * 3. 合并本地补齐结果时先查 `hasClientEntries`：tokscale 已经开始原生报告该
 *    客户端时必须整体丢弃本地 payload（否则同一批生成计两次）。只有来源互不
 *    重叠的（CodeBuddy CLI 与 CN IDE）才 `mergeAlways`。
 *
 * 缓存：`<userData>/usage-local-usage.json` 让首屏先画上一次的数字；扫描失败而
 * 缓存存在时返回缓存 + `error`，UI 标「数据可能过期」而不是假装干净。
 *
 * 隐私：只有聚合后的数字离开这个模块，提示词与回复内容从不读取。
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import tokscalePkg from 'tokscale/package.json'

import {
  TOKSCALE_CLIENTS,
  hasClientEntries,
  mergeGraphPayloads,
  type TokScanResult
} from '../../shared/usage/localUsage'
import { readJson, writeJson } from '../store'
import { sanitizeScanError } from './scanError'
import { readAntigravityUsage } from './local/antigravity'
import { readCindyUsage } from './local/cindy'
import { readCodeBuddyUsage } from './local/codebuddy'
import { readDshUsage } from './local/dsh'
import { readMiniMaxCodeUsage } from './local/mcode'
import { readQoderUsage } from './local/qoder'

/**
 * 扫描组件的包版本，只用于诊断日志。
 *
 * 这个静态 import 是 `node scripts/verify-deps.cjs` 依赖分类门禁的锚点：它确认
 * `tokscale` 是主进程真实的 runtime 依赖（因此属于 `dependencies`，打包时会被
 * 外置并随安装包分发）。删掉它会让门禁判定 `tokscale` 未被主进程引用。
 */
export const TOKSCALE_PACKAGE_VERSION: string =
  typeof (tokscalePkg as { version?: unknown }).version === 'string'
    ? (tokscalePkg as { version: string }).version
    : 'unknown'

/** 各平台/架构对应的二进制包（npm optionalDependencies 链的末端） */
const PLATFORM_PACKAGES: Record<string, Record<string, string[]>> = {
  win32: {
    x64: ['@tokscale/cli-win32-x64-msvc'],
    // arm64 同时有 msvc 与通用两个包名，按优先级逐个探测
    arm64: ['@tokscale/cli-win32-arm64-msvc', '@tokscale/cli-win32-arm64']
  },
  darwin: {
    arm64: ['@tokscale/cli-darwin-arm64'],
    x64: ['@tokscale/cli-darwin-x64']
  },
  linux: {
    x64: ['@tokscale/cli-linux-x64-gnu'],
    arm64: ['@tokscale/cli-linux-arm64-gnu']
  }
}

/** 解析 `tokscale graph` 的二进制路径；不可用返回 null（UI 诚实提示组件缺失） */
export function resolveTokscaleBin(): string | null {
  const candidates = PLATFORM_PACKAGES[process.platform]?.[process.arch]
  if (!candidates || candidates.length === 0) return null
  const bases: string[] = []
  try {
    bases.push(app.getAppPath())
  } catch {
    // 离线测试没有 electron app 路径，退回当前工作目录
  }
  bases.push(process.cwd())
  for (const base of bases) {
    for (const pkgName of candidates) {
      try {
        const nodeRequire = createRequire(join(base, 'noop.js'))
        const pkgJson = nodeRequire.resolve(`${pkgName}/package.json`)
        // require.resolve 给的是 asar 里的虚拟路径；真实二进制在 asarUnpack 的
        // app.asar.unpacked 下，spawn 必须拿后者
        const bin = join(dirname(pkgJson), 'bin', process.platform === 'win32' ? 'tokscale.exe' : 'tokscale')
        const real = bin.includes('app.asar') ? bin.replace('app.asar', 'app.asar.unpacked') : bin
        // 未打包的开发树没有 asar 目录，unpacked 路径可能不存在：两种都接受
        if (existsSync(real)) return real
        if (real !== bin && existsSync(bin)) return bin
      } catch {
        // 这个平台包没装：试下一个
      }
    }
  }
  return null
}

/**
 * 提炼 tokscale 的 stderr：spinner 帧污染了捕获内容（ANSI 转义 + `\r` 覆盖），
 * 而 panic 时 `panicked at …` 那行是唯一能定位失败的线索 —— 先给它，再给一段
 * 清理过的有界日志做上下文。
 */
export function summarizeTokscaleStderr(raw: string): string {
  const clean = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => line.slice(line.lastIndexOf('\r') + 1))
    .join('\n')
  const panic = clean.split('\n').find((line) => line.includes('panicked at'))
  const body = panic ? `${panic.trim()} | ${clean.trim()}` : clean.trim()
  return body.slice(0, 1200)
}

/** 扫描超时：240s（一次全量扫描要读遍磁盘上的所有会话） */
export const TOKSCALE_TIMEOUT_MS = 240_000

/** 逐客户端降级时，失败后等一会儿再试一次（竞态写坏的尾行通常自愈） */
const DEFAULT_RETRY_DELAY_MS = 2_000

/** 可注入的进程执行器：生产是 spawn，离线测试是假 runner */
export type TokscaleRunner = (bin: string, args: string[], timeoutMs: number) => Promise<unknown>

export interface LocalUsageServiceDeps {
  /** 二进制解析（默认 {@link resolveTokscaleBin}）；测试可让它返回 null */
  resolveBinary?: () => string | null
  /** 进程执行器；测试注入假的，绝不 spawn 真实二进制 */
  runner?: TokscaleRunner
  /** 缓存文件路径（默认 `<userData>/usage-local-usage.json`） */
  cachePath?: string
  /** 本地补齐读取器（默认接入 `./local/*`）；测试可注入轻量假实现 */
  localCollectors?: LocalCollector[]
  /** 逐客户端降级失败后的重试等待（默认 2s；测试传 0） */
  retryDelayMs?: number
  /** 用户主目录（默认 `homedir()`） */
  homeDir?: string
  /** 平台 appData 根（默认 `app.getPath('appData')`；Cindy 的 agent home 在这里） */
  appDataDir?: string
  now?: () => number
  log?: (message: string) => void
}

/** 一个本地补齐读取器 */
export interface LocalCollector {
  /** 这个 payload 归属的 tokscale 客户端 id（`hasClientEntries` 的查询键） */
  client: string
  /** 读取；没有数据返回 null */
  read: () => Promise<unknown | null>
  /** 即便 tokscale 已报告该客户端也合并（来源互不重叠） */
  mergeAlways?: boolean
}

interface LocalUsageCacheFile {
  daily?: unknown
  error?: string
  skippedClients?: string[]
  skippedDetails?: Record<string, string>
  scannedAt?: number
}

/** 默认缓存文件 */
export function defaultLocalUsageCachePath(userDataPath: string): string {
  return join(userDataPath, 'usage-local-usage.json')
}

const sleep = (ms: number): Promise<void> =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 默认执行器：spawn 二进制，240s 超时（timer 必须 `unref()`，扫描不能吊住退出）。
 * 非 0 退出码但 stdout 已是完整 JSON 时容错接受 —— tokscale 的定价刷新偶尔在打印
 * 完整 JSON 之后才 panic。
 */
export function spawnTokscaleRunner(bin: string, args: string[], timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true })
    let out = ''
    let err = ''
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 进程可能已经退出
      }
      finish(() => reject(new Error('tokscale scan timed out')))
    }, timeoutMs)
    timer.unref()
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString()
    })
    child.on('close', (code) => {
      finish(() => {
        if (code !== 0) {
          try {
            const parsed = JSON.parse(out) as unknown
            if (parsed && typeof parsed === 'object') return resolve(parsed)
          } catch {
            // 落到下面的拒绝
          }
          return reject(new Error(`tokscale exited ${code}: ${summarizeTokscaleStderr(err)}`))
        }
        try {
          resolve(JSON.parse(out))
        } catch {
          reject(new Error('tokscale returned non-JSON output'))
        }
      })
    })
    child.on('error', (error) => {
      finish(() => reject(error))
    })
  })
}

/** 主进程纳入扫描的本地补齐客户端（tokscale 覆盖不到或覆盖的是别的存储） */
function defaultLocalCollectors(deps: Required<Pick<LocalUsageServiceDeps, 'homeDir' | 'appDataDir'>>): LocalCollector[] {
  const { homeDir, appDataDir } = deps
  return [
    // DSH 由 we 自己读：tokscale 的 DSH 读取器一条坏事件就丢整份 transcript，
    // 所以 `dsh` 不在 TOKSCALE_CLIENTS 里；上游一旦真的报告它，mergeAlways
    // 会让同一批事件计两次，故这里用默认的去重规则。
    { client: 'dsh', read: () => readDshUsage(homeDir) },
    { client: 'mcode', read: () => readMiniMaxCodeUsage(homeDir) },
    { client: 'antigravity', read: () => readAntigravityUsage(homeDir) },
    // CodeBuddy CN IDE 与 tokscale 扫的 CLI transcripts 互不重叠 → 无条件合并
    { client: 'codebuddy', read: () => readCodeBuddyUsage(homeDir), mergeAlways: true },
    { client: 'cindy', read: () => readCindyUsage(appDataDir), mergeAlways: true },
    { client: 'qoder', read: () => readQoderUsage(homeDir, { client: 'qoder' }) },
    { client: 'qoder-global', read: () => readQoderUsage(homeDir, { client: 'qoder-global' }) }
  ]
}

export interface LocalUsageService {
  /** 读缓存（首屏先画）；没有缓存返回 null */
  getCached(): TokScanResult | null
  /** 触发一次扫描；并发调用共享同一个 inflight promise */
  scan(): Promise<TokScanResult>
  /** 二进制是否可用（UI 据此提示「扫描组件缺失」） */
  binaryAvailable(): boolean
}

/**
 * 创建扫描服务。`deps` 是测试缝：生产不传（读默认路径、用真实 spawn），离线
 * 测试注入假 runner / 临时缓存路径 / 假读取器，绝不碰真实主目录或外网。
 */
export function createLocalUsageService(deps: LocalUsageServiceDeps = {}): LocalUsageService {
  const resolveBinary = deps.resolveBinary ?? resolveTokscaleBin
  const runner = deps.runner ?? spawnTokscaleRunner
  const cachePath =
    deps.cachePath ??
    defaultLocalUsageCachePath(app.getPath('userData'))
  const homeDir = deps.homeDir ?? homedir()
  const appDataDir = deps.appDataDir ?? safeAppData()
  const retryDelayMs = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? ((): void => {})
  const collectors = deps.localCollectors ?? defaultLocalCollectors({ homeDir, appDataDir })
  log(`local usage scanner ready (tokscale ${TOKSCALE_PACKAGE_VERSION})`)

  let inflight: Promise<TokScanResult> | null = null
  let cached: LocalUsageCacheFile | null = null
  let cachedLoaded = false

  function loadCache(): LocalUsageCacheFile | null {
    if (cachedLoaded) return cached
    cachedLoaded = true
    const parsed = readJson<LocalUsageCacheFile>(cachePath)
    cached = parsed && typeof parsed === 'object' ? parsed : null
    return cached
  }

  function saveCache(result: TokScanResult): void {
    const payload: LocalUsageCacheFile = {
      ...(result.daily !== undefined ? { daily: result.daily } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.skippedClients ? { skippedClients: result.skippedClients } : {}),
      ...(result.skippedDetails ? { skippedDetails: result.skippedDetails } : {}),
      ...(result.scannedAt !== undefined ? { scannedAt: result.scannedAt } : {})
    }
    try {
      writeJson(cachePath, payload)
      cached = payload
      cachedLoaded = true
    } catch (error) {
      // 缓存写失败只影响「下次首屏」，绝不影响本次结果
      log(`local-usage cache write failed: ${String(error)}`)
    }
  }

  /** 把本地补齐 payload 并进扫描结果，带重复计数守卫 */
  function withLocalAgents(base: unknown, payloads: Array<{ client: string; payload: unknown; mergeAlways?: boolean }>): unknown {
    const missing = payloads.filter(
      (entry) => entry.mergeAlways || !hasClientEntries(base, entry.client)
    )
    return missing.length === 0 ? base : mergeGraphPayloads([base, ...missing.map((entry) => entry.payload)])
  }

  /** 逐客户端降级：健康的合并，失败的记 id + 脱敏原因 */
  async function scanPerClient(
    bin: string,
    baseArgs: string[]
  ): Promise<{ daily: unknown; skippedClients: string[]; skippedDetails: Record<string, string> } | null> {
    const payloads: unknown[] = []
    const skippedClients: string[] = []
    const skippedDetails: Record<string, string> = {}
    for (const client of TOKSCALE_CLIENTS) {
      // baseArgs = ['graph', '--client', <combined>, '--since', ...]：
      // 丢掉前三个（含合并列表）换成单客户端形式
      const args = ['graph', '--client', client, ...baseArgs.slice(3)]
      try {
        payloads.push(await runner(bin, args, TOKSCALE_TIMEOUT_MS))
      } catch {
        await sleep(retryDelayMs)
        try {
          payloads.push(await runner(bin, args, TOKSCALE_TIMEOUT_MS))
        } catch (retryError) {
          skippedClients.push(client)
          const reason = sanitizeScanError(retryError)
          // 渲染层会在 tooltip 里展示这个原因（panic 会点名它读的会话文件），
          // 所以与整体失败文案走同一套掩码
          skippedDetails[client] = reason || `scan failed: ${client}`
        }
      }
    }
    if (payloads.length === 0) return null
    return { daily: mergeGraphPayloads(payloads), skippedClients, skippedDetails }
  }

  async function runScan(): Promise<TokScanResult> {
    const scannedAt = now()
    const binary = resolveBinary()
    if (binary == null) {
      // 不伪造 0：组件缺失是一个诚实的提示，而不是「没有用量」
      return {
        error: 'local scan component is not available for this platform',
        binaryAvailable: false,
        scannedAt
      }
    }

    const localPayloads: Array<{ client: string; payload: unknown; mergeAlways?: boolean }> = []
    for (const collector of collectors) {
      try {
        const payload = await collector.read()
        if (payload != null) {
          localPayloads.push({
            client: collector.client,
            payload,
            ...(collector.mergeAlways ? { mergeAlways: true } : {})
          })
        }
      } catch (error) {
        // 单家读取失败不影响其他：读本地存储本来就可能撞上被占用的文件
        log(`local collector ${collector.client} failed: ${sanitizeScanError(error)}`)
      }
    }

    // `--offline`：只读本地数据 + 已有定价缓存，不发任何网络请求。本地面板不该
    // 因为扫描就把会话目录信息或模型 id 送出去，也不需要联网才有结果。
    const baseArgs = [
      'graph',
      '--client',
      TOKSCALE_CLIENTS.join(','),
      '--since',
      '2020-01-01',
      '--no-spinner',
      '--offline'
    ]

    let daily: unknown = null
    try {
      daily = await runner(binary, baseArgs, TOKSCALE_TIMEOUT_MS)
    } catch {
      // 一次静默重试覆盖瞬时失败（杀毒扫描、spawn 抖动）
      try {
        daily = await runner(binary, baseArgs, TOKSCALE_TIMEOUT_MS)
      } catch {
        daily = null
      }
    }

    if (daily != null) {
      // The combined scan reports most clients, but the locally read ones whose
      // stores tokscale never touches (CodeBuddy CN IDE, Cindy) must still join
      // — with the same double-count guard the degraded path uses.
      const result: TokScanResult = { daily: withLocalAgents(daily, localPayloads), scannedAt, binaryAvailable: true }
      saveCache(result)
      return result
    }

    const degraded = await scanPerClient(binary, baseArgs)
    if (degraded != null) {
      const merged = withLocalAgents(degraded.daily, localPayloads)
      const result: TokScanResult = {
        daily: merged,
        scannedAt,
        skippedClients: degraded.skippedClients,
        skippedDetails: degraded.skippedDetails,
        binaryAvailable: true
      }
      saveCache(result)
      return result
    }

    // 全部客户端都失败：本地补齐读到的数据仍然胜过空白卡片
    if (localPayloads.length > 0) {
      const result: TokScanResult = {
        daily: mergeGraphPayloads(localPayloads.map((entry) => entry.payload)),
        scannedAt,
        binaryAvailable: true
      }
      saveCache(result)
      return result
    }

    const failure = {
      error: sanitizeScanError(new Error('tokscale scan failed for every client')) || 'tokscale scan failed',
      binaryAvailable: true,
      scannedAt
    }
    const previous = loadCache()
    if (previous?.daily !== undefined) {
      // 有缓存：数字是真的，只是不新鲜 —— 附上失败原因让 UI 标注
      return {
        daily: previous.daily,
        error: failure.error,
        binaryAvailable: true,
        scannedAt: typeof previous.scannedAt === 'number' ? previous.scannedAt : scannedAt,
        ...(previous.skippedClients ? { skippedClients: previous.skippedClients } : {}),
        ...(previous.skippedDetails ? { skippedDetails: previous.skippedDetails } : {})
      }
    }
    return failure
  }

  return {
    getCached(): TokScanResult | null {
      const entry = loadCache()
      if (!entry) return null
      return {
        ...(entry.daily !== undefined ? { daily: entry.daily } : {}),
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.skippedClients ? { skippedClients: entry.skippedClients } : {}),
        ...(entry.skippedDetails ? { skippedDetails: entry.skippedDetails } : {}),
        ...(typeof entry.scannedAt === 'number' ? { scannedAt: entry.scannedAt } : {}),
        binaryAvailable: resolveBinary() != null
      }
    },
    scan(): Promise<TokScanResult> {
      if (inflight) return inflight
      inflight = runScan().finally(() => {
        inflight = null
      })
      return inflight
    },
    binaryAvailable(): boolean {
      return resolveBinary() != null
    }
  }
}

/** `app.getPath('appData')` 的安全读法（测试里 electron 是 stub） */
function safeAppData(): string {
  try {
    return app.getPath('appData')
  } catch {
    return process.env.APPDATA ?? ''
  }
}

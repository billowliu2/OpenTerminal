import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 定位三家编码智能体的配置文件。
 *
 * 三家都允许用环境变量搬走数据目录，mcode 还处在**默认目录迁移中**：已安装的
 * 0.4.12 仍读 `~/.minimax`，源码树已经返回 `~/.minimax-code`。写死任何一个都会
 * 在下次升级时坏掉，所以逐个探测候选目录，以「那里真的有配置文件」为最终判据。
 *
 * `~/.minimax-code` 是个值得点名的陷阱：今天它是 npm 的安装前缀（releases/、
 * current 指针、内置 node），没有配置文件 —— 但它也是源码树即将使用的数据目录。
 * 两个都探、优先真有文件的那个，才能同时覆盖两代。
 */

import type { AgentId } from '../../shared/usage/agentConfig'

// agent id 的唯一定义在共享契约里；这里重新导出，既有 import 不受影响。
export type { AgentId }

export interface AgentLocation {
  id: AgentId
  /** 实际使用的配置文件；未配置时为 null */
  configPath: string | null
  /** 配置文件所在目录；未找到时为 null */
  dataDir: string | null
  /** 按顺序探测过的数据目录 —— 下发出去，UI 才能解释「为什么没找到」 */
  candidates: string[]
  /** 磁盘上存在的 CLI 入口，按探测顺序 */
  cliPaths: string[]
}

/**
 * 可选的探测上下文。
 *
 * 生产调用一律不传（读 `process.env` / `os.homedir()` / `process.platform`）；
 * 纯 Node 测试注入临时目录，避免触碰真实主目录，也不用 mock 模块。
 */
export interface AgentLocationOptions {
  /** 环境变量表；默认 `process.env` */
  env?: NodeJS.ProcessEnv
  /** 主目录；默认 `os.homedir()` */
  homeDir?: string
  /** 平台；默认 `process.platform` */
  platform?: NodeJS.Platform
  /** PATH 值；默认取 `env.PATH` */
  pathEnv?: string
}

interface ResolvedContext {
  env: NodeJS.ProcessEnv
  home: string
  platform: NodeJS.Platform
  path: string
}

function contextOf(options: AgentLocationOptions | undefined): ResolvedContext {
  const env = options?.env ?? process.env
  return {
    env,
    home: options?.homeDir ?? homedir(),
    platform: options?.platform ?? process.platform,
    path: options?.pathEnv ?? env.PATH ?? ''
  }
}

/** 第一个作为普通文件存在的路径 */
function firstFile(paths: string[]): string | null {
  for (const p of paths) {
    try {
      if (statSync(p).isFile()) return p
    } catch {
      // 大多数候选本来就不存在，这是正常情况
    }
  }
  return null
}

/** 非空去空白的环境变量值 */
function envOf(ctx: ResolvedContext, name: string): string | undefined {
  const v = ctx.env[name]?.trim()
  return v ? v : undefined
}

/**
 * kimi 可能使用的全部数据目录，最具体的在前。
 * `KIMI_CODE_HOME` 是文档化变量；CLI 自己的 `--home` 参数在命令行运行时优先，
 * 这里无关（我们读文件，不读参数）。
 */
function kimiDataDirs(ctx: ResolvedContext): string[] {
  const out: string[] = []
  const explicit = envOf(ctx, 'KIMI_CODE_HOME')
  if (explicit) out.push(explicit)
  out.push(join(ctx.home, '.kimi-code'))
  return out
}

/**
 * mcode 可能使用的全部目录，最具体的在前。
 *
 * 顺序有意义：`MINIMAX_DATA_DIR`（及遗留的 `MAVIS_DATA_DIR`）优先于两个默认，
 * 而遗留的 `~/.minimax` 先于 `~/.minimax-code` 探测 —— 已安装版今天把文件放在
 * 前者。
 */
function mcodeDataDirs(ctx: ResolvedContext): string[] {
  const out: string[] = []
  const explicit = envOf(ctx, 'MINIMAX_DATA_DIR') ?? envOf(ctx, 'MAVIS_DATA_DIR')
  if (explicit) out.push(explicit)
  out.push(join(ctx.home, '.minimax'))
  out.push(join(ctx.home, '.minimax-code'))
  out.push(join(ctx.home, '.mavis'))
  return out
}

/**
 * mcode 的 CLI 入口候选。
 *
 * 刻意排除 `~/.minimax/bin/{minimax,mavis}.cmd`：真实安装里它们是指向已删除桌面
 * 应用路径的陈旧包装脚本，探到也会报告一个跑不起来的 CLI。
 */
function mcodeCliPaths(ctx: ResolvedContext): string[] {
  const dir = join(ctx.home, '.minimax-code')
  return ctx.platform === 'win32'
    ? [join(dir, 'mcode.cmd'), join(dir, 'mcode.ps1'), join(dir, 'mcode')]
    : [join(dir, 'mcode'), join(dir, 'mcode.sh')]
}

function kimiCliPaths(ctx: ResolvedContext): string[] {
  const out: string[] = []
  const explicit = envOf(ctx, 'KIMI_CODE_HOME')
  const dirs = explicit ? [explicit, join(ctx.home, '.kimi-code')] : [join(ctx.home, '.kimi-code')]
  for (const dir of dirs) {
    out.push(ctx.platform === 'win32' ? join(dir, 'bin', 'kimi.exe') : join(dir, 'bin', 'kimi'))
  }
  return out
}

/**
 * opencode 可能存放配置的全部目录，最具体的在前。
 *
 * opencode 遵循 XDG 约定，所以全局配置在所有平台都在 `~/.config/opencode`
 * （Windows 上也不是 `%APPDATA%`）。
 */
function opencodeDataDirs(ctx: ResolvedContext): string[] {
  const out: string[] = []
  const explicit = envOf(ctx, 'OPENCODE_CONFIG_DIR')
  if (explicit) out.push(explicit)
  out.push(join(ctx.home, '.config', 'opencode'))
  return out
}

/**
 * 在 PATH 上找可执行文件。
 *
 * opencode 通过多个包管理器安装（bun、npm、独立安装器），没有紧邻配置目录的固定
 * 位置 —— 唯一可靠的探测手段就是 PATH 本身。
 */
function findOnPath(ctx: ResolvedContext, names: string[]): string[] {
  // A Windows-style PATH is semicolon-separated even when the caller asked for
  // another platform (tests pin the POSIX branch on a Windows host); splitting
  // on ':' there would cut every drive letter in half.
  const looksWindows = /(^|;)[A-Za-z]:[\\/]/.test(ctx.path)
  const separator = ctx.platform === 'win32' || looksWindows ? ';' : ':'
  const dirs = ctx.path.split(separator).filter(Boolean)
  const found: string[] = []
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) {
        found.push(candidate)
        break
      }
    }
  }
  return found
}

function opencodeCliPaths(ctx: ResolvedContext): string[] {
  return ctx.platform === 'win32'
    ? findOnPath(ctx, ['opencode.exe', 'opencode.cmd', 'opencode.bat'])
    : findOnPath(ctx, ['opencode'])
}

/** 解析一个 agent 的配置位置与 CLI 入口 */
export function resolveAgentLocation(id: AgentId, options?: AgentLocationOptions): AgentLocation {
  const ctx = contextOf(options)

  if (id === 'kimi') {
    const candidates = kimiDataDirs(ctx)
    const configPath = firstFile(candidates.map((d) => join(d, 'config.toml')))
    return {
      id,
      configPath,
      dataDir: configPath ? dirnameOf(configPath) : null,
      candidates,
      cliPaths: kimiCliPaths(ctx).filter(existsSync)
    }
  }

  if (id === 'opencode') {
    const candidates = opencodeDataDirs(ctx)
    // opencode 两种拼写都接受；只有普通拼写不存在时才探 JSONC，让应用真正读取
    // 的那个文件胜出。
    const configPath = firstFile([
      ...candidates.map((d) => join(d, 'opencode.json')),
      ...candidates.map((d) => join(d, 'opencode.jsonc'))
    ])
    return {
      id,
      configPath,
      dataDir: configPath ? dirnameOf(configPath) : null,
      candidates,
      cliPaths: opencodeCliPaths(ctx)
    }
  }

  const candidates = mcodeDataDirs(ctx)
  const configPath = firstFile(candidates.map((d) => join(d, 'config.yaml')))
  return {
    id,
    configPath,
    dataDir: configPath ? dirnameOf(configPath) : null,
    candidates,
    cliPaths: mcodeCliPaths(ctx).filter(existsSync)
  }
}

/** 文件路径的父目录（保持本地实现，避免重复 import node:path） */
function dirnameOf(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return idx > 0 ? filePath.slice(0, idx) : filePath
}

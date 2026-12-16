import { useLayoutEffect, useRef, type ReactNode } from 'react'
// Per-brand imports only: the package barrel re-exports the showcase
// components, whose dependency chain (@lobehub/ui → streamdown, katex, marked,
// MDX, a second copy of motion) puts ~1.5 MB into the entry chunk.
import AlibabaCloud from '@lobehub/icons/es/AlibabaCloud'
import Amp from '@lobehub/icons/es/Amp'
import Antigravity from '@lobehub/icons/es/Antigravity'
import Claude from '@lobehub/icons/es/Claude'
import Cline from '@lobehub/icons/es/Cline'
import CodeBuddy from '@lobehub/icons/es/CodeBuddy'
import Codex from '@lobehub/icons/es/Codex'
import Copilot from '@lobehub/icons/es/Copilot'
import Cursor from '@lobehub/icons/es/Cursor'
import DeepSeek from '@lobehub/icons/es/DeepSeek'
import Devin from '@lobehub/icons/es/Devin'
import Gemini from '@lobehub/icons/es/Gemini'
import GithubCopilot from '@lobehub/icons/es/GithubCopilot'
import Goose from '@lobehub/icons/es/Goose'
import Grok from '@lobehub/icons/es/Grok'
import HermesAgent from '@lobehub/icons/es/HermesAgent'
import Kimi from '@lobehub/icons/es/Kimi'
import KiloCode from '@lobehub/icons/es/KiloCode'
import Kiro from '@lobehub/icons/es/Kiro'
import Minimax from '@lobehub/icons/es/Minimax'
import Mistral from '@lobehub/icons/es/Mistral'
import Novita from '@lobehub/icons/es/Novita'
import Ollama from '@lobehub/icons/es/Ollama'
import OpenClaw from '@lobehub/icons/es/OpenClaw'
import OpenCode from '@lobehub/icons/es/OpenCode'
import OpenRouter from '@lobehub/icons/es/OpenRouter'
import Pi from '@lobehub/icons/es/Pi'
import Qoder from '@lobehub/icons/es/Qoder'
import Qwen from '@lobehub/icons/es/Qwen'
import SiliconCloud from '@lobehub/icons/es/SiliconCloud'
import Stepfun from '@lobehub/icons/es/Stepfun'
import Trae from '@lobehub/icons/es/Trae'
import Volcengine from '@lobehub/icons/es/Volcengine'
import Windsurf from '@lobehub/icons/es/Windsurf'
import XiaomiMiMo from '@lobehub/icons/es/XiaomiMiMo'
import ZAI from '@lobehub/icons/es/ZAI'
import Zhipu from '@lobehub/icons/es/Zhipu'
import { useResolvedTheme } from '@renderer/settings/store'
import { isLightTheme } from '@renderer/theme/semantic'
import commandcodeLogo from '../assets/usage/commandcode.png'
import warpLogo from '../assets/usage/warp.svg'
import workbuddyLogo from '../assets/usage/workbuddy.png'
import zcodeLogo from '../assets/usage/zcode.png'
import cindyLogo from '../assets/usage/cindy.png'
import jetbrainsLogo from '../assets/usage/jetbrains.png'
import opendesignLogo from '../assets/usage/opendesign.png'
import newapiLogo from '../assets/usage/newapi.svg'
import sub2apiLogo from '../assets/usage/sub2api.svg'

/** A brand mark rendered at a pixel size. */
export type BrandIcon = (size: number) => ReactNode

const img = (src: string): BrandIcon => (size) => (
  <img src={src} style={{ width: size, height: size }} className="usage-logo-img" alt="" />
)

/**
 * Provider brand marks keyed by the `logo` slug on `ProviderDef`. Icons ship
 * inside the app bundle, so brand marks render offline (the source project's
 * @lobehub/icons set; per-brand imports keep the showcase barrel out of the
 * bundle). Unknown slugs fall back to the letter tile.
 */
export const PROVIDER_ICONS: Record<string, BrandIcon> = {
  'zhipu-color': (size) => <Zhipu.Color size={size} />,
  // Z.ai ships no .Color variant; .Avatar is its brand tile
  zai: (size) => <ZAI.Avatar size={size} />,
  'MiniMax-color': (size) => <Minimax.Color size={size} />,
  'openrouter-color': (size) => <OpenRouter.Color size={size} />,
  'kimi-color': (size) => <Kimi.Color size={size} />,
  opencode: (size) => <OpenCode.Avatar size={size} />,
  'deepseek-color': (size) => <DeepSeek.Color size={size} />,
  'siliconcloud-color': (size) => <SiliconCloud.Color size={size} />,
  'volcengine-ark': (size) => <Volcengine.Color size={size} />,
  'stepfun-avatar': (size) => <Stepfun.Avatar size={size} />,
  'novita-color': (size) => <Novita.Color size={size} />,
  'ollama-avatar': (size) => <Ollama.Avatar size={size} />,
  'cursor-color': (size) => <Cursor.Avatar size={size} />,
  'copilot-color': (size) => <GithubCopilot.Avatar size={size} />,
  'commandcode-avatar': img(commandcodeLogo),
  warp: img(warpLogo),
  newapi: img(newapiLogo),
  sub2api: img(sub2apiLogo)
}

/** Brand marks for the 25 official subscription cards, keyed by card key. */
export const SUBSCRIPTION_ICONS: Record<string, BrandIcon> = {
  codex: (size) => <Codex.Color size={size} />,
  claude: (size) => <Claude.Color size={size} />,
  gemini: (size) => <Gemini.Color size={size} />,
  // Grok ships no .Color variant; .Avatar is its colored brand tile
  grok: (size) => <Grok.Avatar size={size} />,
  trae: (size) => <Trae.Color size={size} />,
  'trae-intl': (size) => <Trae.Color size={size} />,
  kimi: (size) => <Kimi.Color size={size} />,
  'antigravity-ide': (size) => <Antigravity.Color size={size} />,
  antigravity: (size) => <Antigravity.Color size={size} />,
  'antigravity-cli': (size) => <Antigravity.Color size={size} />,
  cursor: (size) => <Cursor.Avatar size={size} />,
  copilot: (size) => <GithubCopilot.Avatar size={size} />,
  qoder: (size) => <Qoder.Color size={size} />,
  cline: (size) => <Cline.Avatar size={size} />,
  kiro: (size) => <Kiro.Avatar size={size} />,
  kilo: (size) => <KiloCode.Avatar size={size} />,
  devin: (size) => <Devin.Color size={size} />,
  amp: (size) => <Amp.Color size={size} />,
  jetbrains: img(jetbrainsLogo),
  windsurf: (size) => <Windsurf.Avatar size={size} />,
  opendesign: img(opendesignLogo),
  alibaba: (size) => <AlibabaCloud.Color size={size} />,
  qwen: (size) => <Qwen.Color size={size} />,
  alitoken: (size) => <AlibabaCloud.Color size={size} />
}

/**
 * Brand marks of the local agents, keyed by the tokscale client id. Partial on
 * purpose: brands without a recognizable mark (Cline, RooCode, Zed, …) degrade
 * to the letter tile at render time.
 */
export const AGENT_ICONS: Record<string, BrandIcon> = {
  codex: (size) => <Codex.Color size={size} />,
  claude: (size) => <Claude.Color size={size} />,
  kimi: (size) => <Kimi.Color size={size} />,
  opencode: (size) => <OpenCode.Avatar size={size} />,
  gemini: (size) => <Gemini.Color size={size} />,
  qwen: (size) => <Qwen.Color size={size} />,
  copilot: (size) => <Copilot.Color size={size} />,
  trae: (size) => <Trae.Color size={size} />,
  codebuddy: (size) => <CodeBuddy.Color size={size} />,
  qoder: (size) => <Qoder.Color size={size} />,
  // Both Qoder builds share the brand mark; the row label tells them apart
  'qoder-global': (size) => <Qoder.Color size={size} />,
  kiro: (size) => <Kiro.Color size={size} />,
  amp: (size) => <Amp.Color size={size} />,
  dsh: (size) => <DeepSeek.Color size={size} />,
  workbuddy: img(workbuddyLogo),
  zcode: img(zcodeLogo),
  // Both Cindy builds share the product mark — they are one application
  cindy: img(cindyLogo),
  'cindy-global': img(cindyLogo),
  // XiaomiMiMo ships no Color variant — its Avatar tile fills the slot
  micode: (size) => <XiaomiMiMo.Avatar size={size} />,
  // Pi Agent's mark is a black glyph with no Color variant either
  pi: (size) => <Pi.Avatar size={size} />,
  mcode: (size) => <Minimax.Color size={size} />,
  'antigravity-ide': (size) => <Antigravity.Color size={size} />,
  antigravity: (size) => <Antigravity.Color size={size} />,
  'antigravity-cli': (size) => <Antigravity.Color size={size} />
}

/**
 * Brand marks for the new-terminal launcher rows, keyed by the shared
 * `LaunchAgentId`. Partial on purpose: agents with no recognizable brand mark
 * (Aider, Continue, Auggie, …) degrade to the letter tile in `BrandMark`.
 */
export const LAUNCH_AGENT_ICONS: Record<string, BrandIcon> = {
  claude: (size) => <Claude.Color size={size} />,
  codex: (size) => <Codex.Color size={size} />,
  antigravity: (size) => <Antigravity.Color size={size} />,
  grok: (size) => <Grok.Avatar size={size} />,
  copilot: (size) => <GithubCopilot.Avatar size={size} />,
  opencode2: (size) => <OpenCode.Avatar size={size} />,
  opencode: (size) => <OpenCode.Avatar size={size} />,
  'mimo-code': (size) => <XiaomiMiMo.Avatar size={size} />,
  'minimax-code': (size) => <Minimax.Color size={size} />,
  trae: (size) => <Trae.Color size={size} />,
  dsh: (size) => <DeepSeek.Color size={size} />,
  qoder: (size) => <Qoder.Color size={size} />,
  'qoder-cn': (size) => <Qoder.Color size={size} />,
  zcode: img(zcodeLogo),
  pi: (size) => <Pi.Avatar size={size} />,
  gemini: (size) => <Gemini.Color size={size} />,
  goose: (size) => <Goose.Avatar size={size} />,
  amp: (size) => <Amp.Color size={size} />,
  kilo: (size) => <KiloCode.Avatar size={size} />,
  kiro: (size) => <Kiro.Color size={size} />,
  cline: (size) => <Cline.Avatar size={size} />,
  'command-code': img(commandcodeLogo),
  cursor: (size) => <Cursor.Avatar size={size} />,
  kimi: (size) => <Kimi.Color size={size} />,
  'mistral-vibe': (size) => <Mistral.Color size={size} />,
  'qwen-code': (size) => <Qwen.Color size={size} />,
  hermes: (size) => <HermesAgent.Avatar size={size} />,
  openclaw: (size) => <OpenClaw.Color size={size} />,
  codebuddy: (size) => <CodeBuddy.Color size={size} />,
  devin: (size) => <Devin.Color size={size} />
}

function useIsLightTheme(): boolean {
  const theme = useResolvedTheme()
  return isLightTheme(theme.colors.background)
}

/**
 * A brand mark filling a `size` px box, or the first letter of its name when
 * the brand has none. A brand mark brings its own shape (colour, tile or app
 * icon), so it gets no background of its own; the letter fallback keeps the
 * muted tile, because a bare letter is not a logo.
 */
export function BrandMark({
  icon,
  name,
  size = 30,
  invert = false,
  className
}: {
  icon?: BrandIcon
  name: string
  size?: number
  invert?: boolean
  className?: string
}): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  // @lobehub/icons bakes a <title> into every mark; Chromium turns it into a
  // native hover tooltip outside the app's theming. The name lives beside the
  // mark, so the element is aria-hidden and the title is pure noise.
  useLayoutEffect(() => {
    ref.current?.querySelectorAll('title').forEach((node) => node.remove())
  })

  const letter = (name.trim()[0] ?? '?').toUpperCase()
  if (!icon) {
    return (
      <span
        className={`usage-avatar${className ? ` ${className}` : ''}`}
        style={{ width: size, height: size }}
        aria-hidden
      >
        {letter}
      </span>
    )
  }
  return (
    <span
      ref={ref}
      className={`usage-logo${invert ? ' is-invert' : ''}${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size }}
      aria-hidden
    >
      {icon(size)}
    </span>
  )
}

/** Provider brand mark. Kimi's mark is drawn white, so it flips on light. */
export function ProviderMark({
  slug,
  name,
  size,
  className
}: {
  slug?: string
  name: string
  size?: number
  className?: string
}): React.JSX.Element {
  const light = useIsLightTheme()
  return (
    <BrandMark
      icon={slug ? PROVIDER_ICONS[slug] : undefined}
      name={name}
      size={size}
      className={className}
      invert={light && slug === 'kimi-color'}
    />
  )
}

/** Subscription-card brand mark, keyed by the card key. */
export function SubscriptionMark({
  cardKey,
  name,
  size,
  className
}: {
  cardKey: string
  name: string
  size?: number
  className?: string
}): React.JSX.Element {
  return (
    <BrandMark
      icon={SUBSCRIPTION_ICONS[cardKey]}
      name={name}
      size={size}
      className={className}
    />
  )
}

/** Local-agent brand mark, keyed by the tokscale client id. */
export function AgentMark({
  client,
  name,
  size,
  className
}: {
  client: string
  name: string
  size?: number
  className?: string
}): React.JSX.Element {
  const light = useIsLightTheme()
  return (
    <BrandMark
      icon={AGENT_ICONS[client]}
      name={name}
      size={size}
      className={className}
      invert={light && client === 'kimi'}
    />
  )
}

/** Launcher brand mark, keyed by the shared LaunchAgentId. */
export function LaunchAgentMark({
  agentId,
  name,
  size,
  className
}: {
  agentId: string
  name: string
  size?: number
  className?: string
}): React.JSX.Element {
  const light = useIsLightTheme()
  return (
    <BrandMark
      icon={LAUNCH_AGENT_ICONS[agentId]}
      name={name}
      size={size}
      className={className}
      invert={light && agentId === 'kimi'}
    />
  )
}

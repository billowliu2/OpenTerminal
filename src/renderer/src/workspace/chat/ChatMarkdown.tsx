import { useEffect, useMemo, useRef, useState } from 'react'
import { App } from 'antd'

import { DEFAULT_LANGUAGE, tFor, type Language } from '@shared/i18n'
import {
  parseChatMarkdown,
  parseInlineMarkdown,
  type ChatBlock,
  type ChatInlineNode
} from '../agentChatViewModel'
import { IconCopy, IconWrap } from './chatIcons'

const COPY_FEEDBACK_MS = 1600

function InlineNodes({
  nodes,
  language,
  onCopy,
  onCopyFailed
}: {
  nodes: ChatInlineNode[]
  language: Language
  onCopy: (text: string) => void
  onCopyFailed: () => void
}): React.JSX.Element {
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.type) {
          case 'text':
            return <span key={index}>{node.text}</span>
          case 'break':
            return <br key={index} />
          case 'code':
            return (
              <code
                key={index}
                className="workspace-chat-inline-code"
                onClick={(event) => {
                  event.stopPropagation()
                }}
              >
                {node.text}
              </code>
            )
          case 'strong':
            return (
              <strong key={index}>
                <InlineNodes nodes={node.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
              </strong>
            )
          case 'em':
            return (
              <em key={index}>
                <InlineNodes nodes={node.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
              </em>
            )
          case 'strongEm':
            return (
              <strong key={index} className="workspace-chat-strong-em">
                <em>
                  <InlineNodes nodes={node.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
                </em>
              </strong>
            )
          case 'del':
            return (
              <del key={index}>
                <InlineNodes nodes={node.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
              </del>
            )
          case 'link':
            return (
              <a
                key={index}
                className="workspace-chat-link"
                href={node.href}
                title={node.href}
                rel="noopener noreferrer"
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  try {
                    window.open(node.href, '_blank', 'noopener')
                  } catch {
                    onCopyFailed()
                  }
                }}
              >
                <InlineNodes nodes={node.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
              </a>
            )
          default:
            return null
        }
      })}
    </>
  )
}

function ChatCodeBlock({
  code,
  lang,
  language,
  onCopyFailed
}: {
  code: string
  lang?: string
  language: Language
  onCopyFailed: () => void
}): React.JSX.Element {
  const [wrapped, setWrapped] = useState(false)
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const handleCopy = (): void => {
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (!clip || typeof clip.writeText !== 'function') {
      onCopyFailed()
      return
    }
    clip
      .writeText(code)
      .then(() => {
        setCopied(true)
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => {
          setCopied(false)
          timerRef.current = null
        }, COPY_FEEDBACK_MS)
      })
      .catch(() => {
        onCopyFailed()
      })
  }

  const wrapLabel = wrapped ? tFor(language, 'workspace.chat.unwrapLines') : tFor(language, 'workspace.chat.wrapLines')

  return (
    <div className="workspace-chat-code-block">
      <div className="workspace-chat-code-bar">
        <span className="workspace-chat-code-lang">{lang || 'text'}</span>
        <div className="workspace-chat-code-actions">
          <button
            type="button"
            className="workspace-chat-code-action"
            aria-label={wrapLabel}
            aria-pressed={wrapped}
            title={wrapLabel}
            onClick={() => setWrapped((prev) => !prev)}
          >
            <IconWrap size={12} />
          </button>
          <button
            type="button"
            className="workspace-chat-code-action"
            aria-label={tFor(language, 'workspace.chat.copyCode')}
            title={tFor(language, 'workspace.chat.copyCode')}
            onClick={handleCopy}
          >
            {copied ? (
              <span className="workspace-chat-code-copied">{tFor(language, 'workspace.chat.copied')}</span>
            ) : (
              <IconCopy size={12} />
            )}
          </button>
        </div>
      </div>
      <pre className={`workspace-chat-code-body${wrapped ? ' is-wrapped' : ''}`}>
        <code>{code}</code>
      </pre>
    </div>
  )
}

function Blocks({
  blocks,
  language,
  onCopy,
  onCopyFailed
}: {
  blocks: ChatBlock[]
  language: Language
  onCopy: (text: string) => void
  onCopyFailed: () => void
}): React.JSX.Element {
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.type) {
          case 'heading': {
            const level = Math.min(6, Math.max(1, block.level))
            const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
            return (
              <Tag key={index} className={`workspace-chat-md-heading is-h${level}`}>
                <InlineNodes nodes={block.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
              </Tag>
            )
          }
          case 'paragraph':
            return (
              <p key={index} className="workspace-chat-md-paragraph">
                <InlineNodes nodes={block.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
              </p>
            )
          case 'code':
            return (
              <ChatCodeBlock
                key={index}
                code={block.code}
                lang={block.lang}
                language={language}
                onCopyFailed={onCopyFailed}
              />
            )
          case 'list': {
            const Tag = block.ordered ? 'ol' : 'ul'
            return (
              <Tag
                key={index}
                className="workspace-chat-md-list"
                {...(block.ordered && block.start !== 1 ? { start: block.start } : {})}
              >
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex} className="workspace-chat-md-list-item">
                    <Blocks blocks={item.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
                  </li>
                ))}
              </Tag>
            )
          }
          case 'quote':
            return (
              <blockquote key={index} className="workspace-chat-md-quote">
                <Blocks blocks={block.children} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
              </blockquote>
            )
          case 'table':
            return (
              <div key={index} className="workspace-chat-table-wrap">
                <table className="workspace-chat-md-table">
                  <thead>
                    <tr>
                      {block.header.map((cell, cellIndex) => (
                        <th key={cellIndex}>
                          <InlineNodes nodes={cell} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rowIndex) => (
                      <tr key={rowIndex}>
                        {row.map((cell, cellIndex) => (
                          <td key={cellIndex}>
                            <InlineNodes nodes={cell} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          case 'hr':
            return <hr key={index} className="workspace-chat-md-hr" />
          default:
            return null
        }
      })}
    </>
  )
}

/**
 * Render chat Markdown from the structured AST (no raw HTML, no Markdown lib).
 * Fenced code blocks get a header with a wrap toggle + copy button.
 */
export function ChatMarkdown({
  text,
  language = DEFAULT_LANGUAGE,
  className
}: {
  text: string
  language?: Language
  className?: string
}): React.JSX.Element {
  const { message } = App.useApp()
  const blocks = useMemo(() => parseChatMarkdown(text), [text])

  const onCopy = (value: string): void => {
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (!clip || typeof clip.writeText !== 'function') {
      message.error(tFor(language, 'workspace.chat.copyFailed'))
      return
    }
    clip.writeText(value).catch(() => message.error(tFor(language, 'workspace.chat.copyFailed')))
  }
  const onCopyFailed = (): void => {
    message.error(tFor(language, 'workspace.chat.copyFailed'))
  }

  return (
    <div className={`workspace-chat-markdown${className ? ` ${className}` : ''}`}>
      <Blocks blocks={blocks} language={language} onCopy={onCopy} onCopyFailed={onCopyFailed} />
    </div>
  )
}

/** Inline-only variant for one-line previews (empty-state hint, tool rows). */
export function ChatInlineMarkdown({
  text,
  language = DEFAULT_LANGUAGE
}: {
  text: string
  language?: Language
}): React.JSX.Element {
  const nodes = useMemo(() => parseInlineMarkdown(text), [text])
  return (
    <span className="workspace-chat-inline-markdown">
      <InlineNodes nodes={nodes} language={language} onCopy={() => {}} onCopyFailed={() => {}} />
    </span>
  )
}

import { lazy, memo, Suspense, useMemo, type ReactNode } from 'react'
import ReactMarkdown, { type Components, type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { CITATION } from '../lib/format'
import { splitBlocks } from '../lib/markdown-blocks'
import { TIME_HREF, findTimes, remarkTimePoints, useTimeJump } from '../lib/time-jump'
import type { SourceTarget } from '../lib/types'

const MermaidDiagram = lazy(() => import('./MermaidDiagram'))

/** 深层路径只保留最后两级，完整路径放在 title 里 */
function shortCitation(source: string, full: string): string {
  const parts = source.split('/')
  if (parts.length <= 3) return full
  const version = /^@(base|head)$/.test(parts[0]) ? parts[0] + '/' : ''
  return `${version}…/${parts.slice(-2).join('/')}${full.slice(source.length)}`
}

/**
 * 报告正文渲染。反引号里的 `app.log:42` / `app/order.py:10-20` 变成可点击的引用，
 * 点了在右侧原文面板打开（和终端里的 OSC 8 超链接是同一套写法）。
 * 不渲染原始 HTML：报告内容来自模型，可能夹带日志里的任意文本。
 */
export const Markdown = memo(function Markdown({
  text,
  onOpen,
  streaming = false,
}: {
  text: string
  onOpen?: (target: SourceTarget) => void
  streaming?: boolean
}) {
  // 只有能跳到原文的地方（工作区里的回答 / 报告）才把时间点变成跳转
  const onTime = useTimeJump()
  const jump = onOpen ? onTime : null
  const components = useMemo(() => buildComponents(onOpen, jump), [onOpen, jump])
  // Markdown 解析器会自动补齐未闭合的围栏。最后一块仍在输出时，等它稳定后再做图形布局。
  const partial = useMemo(() => buildComponents(onOpen, jump, true), [onOpen, jump])
  const plugins = jump ? TIME_PLUGINS : REMARK_PLUGINS
  // 流式输出时前面的块文本不变，MarkdownBlock 直接复用上次的结果，只重新解析正在写的最后一块
  const blocks = useMemo(() => splitBlocks(text), [text])
  return (
    <div className="markdown">
      {blocks.map((block, index) => (
        <MarkdownBlock
          key={index}
          text={block}
          plugins={plugins}
          components={streaming && index === blocks.length - 1 ? partial : components}
        />
      ))}
    </div>
  )
})

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  plugins,
  components,
}: {
  text: string
  plugins: typeof REMARK_PLUGINS
  components: Components
}) {
  return (
    <ReactMarkdown remarkPlugins={plugins} components={components}>
      {text}
    </ReactMarkdown>
  )
})

const REMARK_PLUGINS: Options['remarkPlugins'] = [remarkGfm]
const TIME_PLUGINS: Options['remarkPlugins'] = [remarkGfm, remarkTimePoints]

const TIME_CLASS =
  'cursor-pointer rounded-sm text-inherit underline decoration-dotted decoration-brand-400 underline-offset-[3px] outline-none hover:bg-brand-soft hover:text-brand-strong focus-visible:ring-2 focus-visible:ring-ring'

function TimeLink({ at, onTime, children, mono }: { at: string; onTime: (at: string) => void; children: ReactNode; mono?: boolean }) {
  return (
    <span
      role="button"
      tabIndex={0}
      onClick={() => onTime(at)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onTime(at)
        }
      }}
      className={`${TIME_CLASS} ${mono ? 'font-mono text-[0.85em]' : ''}`}
      title={`在时间线中定位 ${at.replace('T', ' ')}`}
    >
      {children}
    </span>
  )
}

function buildComponents(onOpen?: (target: SourceTarget) => void, onTime?: ((at: string) => void) | null, partial = false): Components {
  return {
    pre({ node, children }) {
      const code = node?.children[0]
      if (code?.type === 'element' && code.tagName === 'code') {
        const classes = code.properties.className
        const body = code.children[0]
        if (Array.isArray(classes) && classes.some((name) => /^language-mermaid$/i.test(String(name))) && body?.type === 'text') {
          if (partial) return <div className="text-sm text-muted-foreground">正在生成图表…</div>
          const source = body.value.trimEnd()
          return (
            <Suspense fallback={<div className="text-sm text-muted-foreground">正在加载图表…</div>}>
              <MermaidDiagram key={source} source={source} />
            </Suspense>
          )
        }
      }
      return <pre>{children}</pre>
    },
    table({ children }) {
      return (
        <div className="overflow-x-auto">
          <table>{children}</table>
        </div>
      )
    },
    code({ children, className }) {
      const value = String(children ?? '')
      const inline = !className && !value.includes('\n')
      if (inline && onTime) {
        const times = findTimes(value.trim())
        if (times.length === 1 && times[0].text === value.trim()) {
          return (
            <TimeLink at={times[0].value} onTime={onTime} mono>
              {value}
            </TimeLink>
          )
        }
      }
      const match = inline && onOpen ? CITATION.exec(value.trim()) : null
      if (match) {
        const start = Number(match[2])
        const end = match[3] ? Number(match[3]) : start
        const open = () => onOpen?.({ source: match[1], start, end })
        // 用行内 span 而不是 button：button 是行内块，长路径会被撑成一整块居中换行的文字
        return (
          <span
            role="button"
            tabIndex={0}
            onClick={open}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                open()
              }
            }}
            className="cursor-pointer rounded bg-brand-soft px-1 py-0.5 font-mono text-[0.85em] text-brand-strong underline decoration-brand-300 underline-offset-2 outline-none [box-decoration-break:clone] [overflow-wrap:anywhere] hover:bg-brand-100 focus-visible:ring-2 focus-visible:ring-ring dark:decoration-brand-700 dark:hover:bg-brand-900/60"
            title={`在右侧查看原文：${value.trim()}`}
          >
            {shortCitation(match[1], value.trim())}
          </span>
        )
      }
      return <code className={className}>{children}</code>
    },
    a({ href, children }) {
      if (href?.startsWith(TIME_HREF)) {
        const at = href.slice(TIME_HREF.length)
        return onTime ? (
          <TimeLink at={at} onTime={onTime}>
            {children}
          </TimeLink>
        ) : (
          <>{children}</>
        )
      }
      return (
        <a href={href} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      )
    },
  }
}

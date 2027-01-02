import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronUp, PlugZap, Search, WrapText, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, scopeKey, type Scope } from '../lib/api'
import { scrollBehavior } from '../lib/motion'
import { parseMcpSource, parseMcpToolName, splitPath } from '../lib/format'
import { useCopy } from '../lib/hooks'
import { isComposingEvent } from '../lib/shortcuts'
import type { SourceTarget, ToolCall } from '../lib/types'
import { Badge, Button, Card, CardHeader, Empty, ErrorBox, Spinner } from './ui'

const STEP = 50
const MAX_CONTEXT = 200 // Keep in sync with web/sources.py.

function useSourceSearch<T>(matches: T[]) {
  const [finding, setFinding] = useState(false)
  const [needle, setNeedle] = useState('')
  const [cursor, setCursor] = useState(0)
  const safeCursor = matches.length ? Math.min(cursor, matches.length - 1) : 0
  return {
    finding,
    setFinding,
    needle,
    safeCursor,
    currentMatchValue: matches.length ? matches[safeCursor] : undefined,
    onChange: (value: string) => {
      setNeedle(value)
      setCursor(0)
    },
    onStep: (delta: number) => {
      if (!matches.length) return
      setCursor((c) => (Math.min(c, matches.length - 1) + delta + matches.length) % matches.length)
    },
    onClose: () => {
      setFinding(false)
      setNeedle('')
      setCursor(0)
    },
  }
}

export function SourceViewer({
  codeOnly = false,
  scope,
  target,
  turn,
  toolCalls,
}: {
  codeOnly?: boolean
  scope: Scope
  target: SourceTarget | null
  turn?: number
  toolCalls?: ToolCall[]
}) {
  const key = target ? `${target.source}:${target.start}-${target.end}` : ''
  // 将上下文范围与当前 key 绑定，同文件切换行号时首帧即恢复默认 15 行，不发多余请求
  const [ctx, setCtx] = useState({ key, before: 15, after: 15 })
  const before = ctx.key === key ? ctx.before : 15
  const after = ctx.key === key ? ctx.after : 15
  const { state, copy } = useCopy()
  const [wrap, setWrap] = useState(true)
  const highlight = useRef<HTMLDivElement | null>(null)
  const currentMatch = useRef<HTMLDivElement | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const prependAnchor = useRef<{ first: number; scrollHeight: number } | null>(null)

  const mcp = target ? parseMcpSource(target.source) : null

  const query = useQuery({
    queryKey: [...scopeKey(scope), 'source', turn, key, before, after],
    queryFn: ({ signal }) => api.source(scope, target!.source, target!.start, target!.end, before, after, turn, signal),
    staleTime: 0,
    gcTime: 0,
    enabled: !!target && !mcp,
    // 仅扩展同一条引用的上下文时复用旧行；不要把上一个位置的原文放在新标题下。
    placeholderData: (prev) => (prev?.line_start === target?.start && prev?.line_end === target?.end ? prev : undefined),
    retry: false,
  })

  // 向上加载更多行后补偿 scrollTop，避免当前阅读位置向上跳走
  const dataFirst = query.data?.first
  useLayoutEffect(() => {
    const anchor = prependAnchor.current
    const box = scroller.current
    if (!anchor || !box || dataFirst === undefined || dataFirst >= anchor.first) return
    box.scrollTop += box.scrollHeight - anchor.scrollHeight
    prependAnchor.current = null
  }, [dataFirst])

  // 只在切换引用时滚动到高亮行；加载更多上下文时保持当前位置
  const scrolledFor = useRef('')
  useEffect(() => {
    const line = highlight.current
    const box = scroller.current
    if (query.data && !query.isPlaceholderData && scrolledFor.current !== key && line && box) {
      // 宽屏左右对照时原文面板是固定高度的独立滚动区：只滚面板，不带动整页；窄屏上下排列时把面板滚进视野
      if (window.matchMedia('(min-width: 1024px)').matches) {
        box.scrollTo({ top: line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2, behavior: scrollBehavior() })
      } else {
        line.scrollIntoView({ block: 'center', behavior: scrollBehavior() })
      }
      scrolledFor.current = key
    }
  }, [query.data, query.isPlaceholderData, key])

  const [needleInput, setNeedleInput] = useState('')
  const lines = query.data?.lines
  const matches = useMemo(() => {
    const q = needleInput.trim().toLowerCase()
    if (!q || !lines) return []
    return lines.filter((l) => l.text.toLowerCase().includes(q)).map((l) => l.n)
  }, [needleInput, lines])
  const search = useSourceSearch(matches)
  const onNeedleChange = (value: string) => {
    setNeedleInput(value)
    search.onChange(value)
  }
  const onSearchClose = () => {
    setNeedleInput('')
    search.onClose()
  }

  useEffect(() => {
    const line = currentMatch.current
    const box = scroller.current
    if (!matches.length || !line || !box) return
    box.scrollTo({ top: line.offsetTop - box.clientHeight / 2, behavior: scrollBehavior() })
  }, [matches, search.safeCursor])

  if (!target) {
    return (
      <Card className="h-full">
        <CardHeader title={codeOnly ? '源码' : '原文'} />
        {codeOnly ? (
          <Empty>
            点击回答中的 <code className="font-mono">文件:行号</code>，在这里查看源码和上下文。
          </Empty>
        ) : (
          <Empty>
            点击左侧证据、报告里的 <code className="font-mono">文件:行号</code> 引用，或时间线里的错误，
            <br />
            在这里查看日志 / 源码原文或 MCP 调用返回。
          </Empty>
        )}
      </Card>
    )
  }

  if (mcp) {
    return <McpSourceView target={target} mcp={mcp} toolCalls={toolCalls} />
  }

  const data = query.error ? undefined : query.data
  const range = `${target.start}${target.end !== target.start ? `-${target.end}` : ''}`
  const ref = `${target.source}:${range}`
  const { dir, name } = splitPath(target.source)

  return (
    <Card className="flex h-full min-h-0 flex-col">
      <CardHeader
        fill
        title={
          <span className="flex min-w-0 items-center gap-2" title={data?.path ?? ref}>
            {data && (
              <span className="shrink-0">
                <Badge tone={data.kind === 'log' ? 'blue' : 'gray'}>{data.kind === 'log' ? '日志' : (data.revision ?? '源码')}</Badge>
              </span>
            )}
            {/* 目录过长时截断，文件名和行号在窄栏里也能平滑省略 */}
            <span className="flex min-w-0 font-mono text-xs font-normal">
              {dir && <span className="truncate text-muted-foreground">{dir}</span>}
              <span className="min-w-0 truncate font-semibold">
                {name}:{range}
              </span>
            </span>
            {query.isFetching && <Spinner />}
          </span>
        }
      >
        <button
          type="button"
          onClick={() => search.setFinding((v) => !v)}
          aria-pressed={search.finding}
          aria-label="在原文中查找"
          title="在已加载的原文中查找"
          className={`inline-flex size-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${search.finding ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}`}
        >
          <Search className="size-3.5" aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => setWrap((v) => !v)}
          aria-pressed={wrap}
          aria-label="自动换行"
          title={wrap ? '自动换行：开' : '自动换行：关'}
          className={`inline-flex size-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${wrap ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}`}
        >
          <WrapText className="size-3.5" aria-hidden />
        </button>
        <Button variant="ghost" className="text-xs" onClick={() => void copy(ref)}>
          {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败，请手动选中' : '复制引用'}
        </Button>
      </CardHeader>
      {search.finding && (
        <FindBar
          needle={search.needle}
          count={matches.length}
          cursor={search.safeCursor}
          onChange={onNeedleChange}
          onStep={search.onStep}
          onClose={onSearchClose}
        />
      )}
      {query.error && (
        <div className="p-4">
          <ErrorBox error={query.error} />
        </div>
      )}
      {data && (
        <div ref={scroller} className="relative min-h-0 flex-1 overflow-auto">
          {data.first > 1 && before < MAX_CONTEXT && (
            <LoadMore
              onClick={() => {
                if (scroller.current) prependAnchor.current = { first: data.first, scrollHeight: scroller.current.scrollHeight }
                setCtx({ key, before: Math.min(before + STEP, MAX_CONTEXT), after })
              }}
              label={`向上加载 ${STEP} 行（从第 ${data.first} 行起）`}
            />
          )}
          <div className={`font-mono text-xs leading-5 ${wrap ? '' : 'w-max min-w-full'}`}>
            {data.lines.map(({ n, text }) => {
              const marked = n >= data.line_start && n <= data.line_end
              const current = search.currentMatchValue === n
              return (
                <div
                  // 换一条证据时重新挂载被引用的行，让定位动画再播一次
                  key={marked ? `${data.path}:${data.line_start}-${data.line_end}#${n}` : n}
                  ref={(node) => {
                    if (n === data.line_start) highlight.current = node
                    if (current) currentMatch.current = node
                  }}
                  className={`flex ${marked ? 'animate-locate bg-amber-100/80 dark:bg-amber-900/30' : 'hover:bg-muted/40'} ${current ? 'outline outline-1 -outline-offset-1 outline-brand-400' : ''}`}
                >
                  <span
                    className={`sticky left-0 min-w-14 shrink-0 select-none border-r px-2 text-right tabular-nums ${marked ? 'border-amber-400 bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300' : 'border-border/70 bg-card text-muted-foreground/70'}`}
                  >
                    {n}
                  </span>
                  <span
                    className={`px-3 text-foreground ${wrap ? 'whitespace-pre-wrap break-words [overflow-wrap:anywhere]' : 'whitespace-pre'}`}
                  >
                    {text ? <Highlighted text={text} needle={search.needle} /> : ' '}
                  </span>
                </div>
              )
            })}
          </div>
          {data.has_more && after < MAX_CONTEXT && (
            <LoadMore onClick={() => setCtx({ key, before, after: Math.min(after + STEP, MAX_CONTEXT) })} label={`向下加载 ${STEP} 行`} />
          )}
          <p className="border-t border-border px-3 py-1.5 text-xs tabular-nums text-muted-foreground [overflow-wrap:anywhere]">
            {data.path}
            {data.total_lines ? ` · 共 ${data.total_lines.toLocaleString()} 行` : ''}
          </p>
        </div>
      )}
    </Card>
  )
}

function Highlighted({ text, needle }: { text: string; needle: string }) {
  const q = needle.trim()
  if (!q) return <>{text}</>
  const lower = text.toLowerCase()
  const target = q.toLowerCase()
  const parts: ReactNode[] = []
  let from = 0
  let at = lower.indexOf(target)
  while (at !== -1) {
    if (at > from) parts.push(text.slice(from, at))
    parts.push(
      <mark key={at} className="rounded-sm bg-highlight text-inherit">
        {text.slice(at, at + q.length)}
      </mark>,
    )
    from = at + q.length
    at = lower.indexOf(target, from)
  }
  if (from < text.length) parts.push(text.slice(from))
  return <>{parts}</>
}

function McpSourceView({
  target,
  mcp,
  toolCalls,
}: {
  target: SourceTarget
  mcp: { server: string; tool: string }
  toolCalls?: ToolCall[]
}) {
  const { state, copy } = useCopy()
  const [wrap, setWrap] = useState(true)
  const [needleInput, setNeedleInput] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const firstExcerptHit = useRef<HTMLDivElement | null>(null)
  const currentMatch = useRef<HTMLDivElement | null>(null)

  const normTool = mcp.tool.toLowerCase().replace(/-/g, '_')
  const matchedCalls = useMemo(
    () =>
      (toolCalls ?? []).filter((call) => {
        if (!call.output) return false
        const parsed = parseMcpToolName(call.name)
        if (!parsed || parsed.server.toLowerCase() !== mcp.server.toLowerCase()) return false
        if (!normTool) return true
        return parsed.tool.toLowerCase().replace(/-/g, '_') === normTool
      }),
    [toolCalls, mcp.server, normTool],
  )

  const excerptLines = useMemo(
    () =>
      (target.excerpt ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length >= 6),
    [target.excerpt],
  )

  const parsedCalls = useMemo(
    () =>
      matchedCalls.map((call, callIdx) => ({
        call,
        callIdx,
        lines: (call.output ?? '').split(/\r?\n/).map((text, idx) => {
          const trimmed = text.trim()
          const hit =
            trimmed.length > 0 && excerptLines.some((ex) => trimmed.includes(ex) || (trimmed.length >= 12 && ex.includes(trimmed)))
          return { key: `${callIdx}-${idx + 1}`, n: idx + 1, text, hit }
        }),
      })),
    [matchedCalls, excerptLines],
  )

  const matches = useMemo(() => {
    const q = needleInput.trim().toLowerCase()
    if (!q) return []
    const out: string[] = []
    for (const block of parsedCalls) {
      for (const line of block.lines) {
        if (line.text.toLowerCase().includes(q)) out.push(line.key)
      }
    }
    return out
  }, [needleInput, parsedCalls])
  const search = useSourceSearch(matches)
  const onNeedleChange = (value: string) => {
    setNeedleInput(value)
    search.onChange(value)
  }
  const onSearchClose = () => {
    setNeedleInput('')
    search.onClose()
  }

  const targetKey = `${target.source}:${target.excerpt ?? ''}`
  const scrolledFor = useRef('')
  useEffect(() => {
    if (scrolledFor.current === targetKey) return
    const node = firstExcerptHit.current
    const box = scroller.current
    if (node && box) {
      box.scrollTo({ top: Math.max(0, node.offsetTop - box.clientHeight / 3), behavior: scrollBehavior() })
      scrolledFor.current = targetKey
    }
  }, [targetKey, parsedCalls])

  useEffect(() => {
    const node = currentMatch.current
    const box = scroller.current
    if (!matches.length || !node || !box) return
    box.scrollTo({ top: Math.max(0, node.offsetTop - box.clientHeight / 2), behavior: 'smooth' })
  }, [matches, search.safeCursor])

  const label = mcp.tool ? `${mcp.server}/${mcp.tool}` : mcp.server
  let assignedFirstHit = false

  return (
    <Card className="flex h-full min-h-0 flex-col">
      <CardHeader
        fill
        title={
          <span className="flex min-w-0 items-center gap-2" title={target.source}>
            <Badge tone="blue">
              <PlugZap className="size-3" aria-hidden />
              MCP
            </Badge>
            <span className="truncate font-mono text-xs font-semibold">{label}</span>
          </span>
        }
      >
        {parsedCalls.length > 0 && (
          <>
            <button
              type="button"
              onClick={() => search.setFinding((v) => !v)}
              aria-pressed={search.finding}
              aria-label="在原文中查找"
              title="在 MCP 返回原文中查找"
              className={`inline-flex size-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${search.finding ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}`}
            >
              <Search className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => setWrap((v) => !v)}
              aria-pressed={wrap}
              aria-label="自动换行"
              title={wrap ? '自动换行：开' : '自动换行：关'}
              className={`inline-flex size-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${wrap ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}`}
            >
              <WrapText className="size-3.5" aria-hidden />
            </button>
          </>
        )}
        <Button variant="ghost" className="text-xs" onClick={() => void copy(target.source)}>
          {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制引用'}
        </Button>
      </CardHeader>
      {search.finding && parsedCalls.length > 0 && (
        <FindBar
          needle={search.needle}
          count={matches.length}
          cursor={search.safeCursor}
          onChange={onNeedleChange}
          onStep={search.onStep}
          onClose={onSearchClose}
        />
      )}
      <div ref={scroller} className="relative min-h-0 flex-1 space-y-3 overflow-auto p-3">
        {target.excerpt && (
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">证据摘录</p>
            <pre className="overflow-auto whitespace-pre-wrap break-words rounded-lg border border-brand-200/70 bg-brand-soft/40 p-2.5 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere] dark:border-brand-800/70">
              {target.excerpt}
            </pre>
          </div>
        )}
        {parsedCalls.length > 0 ? (
          parsedCalls.map(({ call, callIdx, lines }) => (
            <div key={call.call_id ?? callIdx} className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">本轮 MCP 返回原文{parsedCalls.length > 1 ? ` #${callIdx + 1}` : ''}</span>
                {call.summary && <span className="font-mono text-[11px]">{call.summary}</span>}
              </div>
              {call.args && Object.keys(call.args).length > 0 && (
                <p className="truncate font-mono text-[11px] text-muted-foreground" title={JSON.stringify(call.args)}>
                  参数：{JSON.stringify(call.args)}
                </p>
              )}
              <div className="overflow-x-auto rounded-lg border border-border bg-background/70">
                <div className={`font-mono text-xs leading-5 ${wrap ? '' : 'w-max min-w-full'}`}>
                  {lines.map((line) => {
                    const isCurrent = search.currentMatchValue === line.key
                    const setFirstHit = line.hit && !assignedFirstHit
                    if (setFirstHit) assignedFirstHit = true
                    return (
                      <div
                        key={line.key}
                        ref={(node) => {
                          if (setFirstHit) firstExcerptHit.current = node
                          if (isCurrent) currentMatch.current = node
                        }}
                        className={`flex ${line.hit ? 'bg-amber-100/80 dark:bg-amber-900/30' : 'hover:bg-muted/40'} ${isCurrent ? 'outline outline-1 -outline-offset-1 outline-brand-400' : ''}`}
                      >
                        <span
                          className={`sticky left-0 min-w-12 shrink-0 select-none border-r px-2 text-right tabular-nums ${line.hit ? 'border-amber-400 bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300' : 'border-border/70 bg-card text-muted-foreground/70'}`}
                        >
                          {line.n}
                        </span>
                        <span
                          className={`px-2.5 text-foreground ${wrap ? 'whitespace-pre-wrap break-words [overflow-wrap:anywhere]' : 'whitespace-pre'}`}
                        >
                          {line.text ? <Highlighted text={line.text} needle={search.needle} /> : ' '}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          ))
        ) : (
          <p className="text-xs leading-5 text-muted-foreground">
            该证据来自外部 MCP 服务（<code className="font-mono">{target.source}</code>），无对应本地文件。
            {!target.excerpt && '可在执行记录页查看该轮完整 MCP 工具输出。'}
          </p>
        )}
      </div>
    </Card>
  )
}

function FindBar({
  needle,
  count,
  cursor,
  onChange,
  onStep,
  onClose,
}: {
  needle: string
  count: number
  cursor: number
  onChange: (value: string) => void
  onStep: (delta: number) => void
  onClose: () => void
}) {
  const iconBtn =
    'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50'
  return (
    <div
      className="flex items-center gap-1 border-b border-border px-3 py-1.5 transition-shadow focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/40"
      onKeyDown={(e) => {
        if (isComposingEvent(e)) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <input
        autoFocus
        type="text"
        value={needle}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (isComposingEvent(e)) return
          if (e.key === 'Enter' && count) {
            e.preventDefault()
            onStep(e.shiftKey ? -1 : 1)
          }
        }}
        placeholder="查找（Enter 下一个，Shift+Enter 上一个）"
        aria-label="在原文中查找"
        className="min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground"
      />
      {needle && (
        <span className="shrink-0 px-1 text-xs tabular-nums text-muted-foreground" aria-live="polite">
          {count ? `${cursor + 1}/${count}` : '无匹配'}
        </span>
      )}
      <button
        type="button"
        onClick={() => onStep(-1)}
        disabled={!count}
        aria-label="上一个匹配"
        title="上一个（Shift+Enter）"
        className={iconBtn}
      >
        <ChevronUp className="size-3.5" aria-hidden />
      </button>
      <button type="button" onClick={() => onStep(1)} disabled={!count} aria-label="下一个匹配" title="下一个（Enter）" className={iconBtn}>
        <ChevronDown className="size-3.5" aria-hidden />
      </button>
      <button type="button" onClick={onClose} aria-label="关闭查找" title="关闭（Esc）" className={iconBtn}>
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  )
}

function LoadMore({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="block w-full border-y border-dashed border-zinc-200 py-1 text-center text-xs text-muted-foreground hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-800"
    >
      {label}
    </button>
  )
}

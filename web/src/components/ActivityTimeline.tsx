import {
  BarChart3,
  Binary,
  Bot,
  Check,
  ChevronDown,
  CirclePause,
  FileCode2,
  Files,
  FileText,
  FolderTree,
  GitCommitHorizontal,
  GitCompare,
  History,
  Lightbulb,
  PlugZap,
  Route,
  ScanSearch,
  Search,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react'
import { memo, useState } from 'react'
import { parseMcpToolName, visibleReport } from '../lib/format'
import { Collapse, Spinner } from './ui'

export interface ToolActivity {
  id: string
  label: string
  name: string
  detail: string
  note?: string
  subagent?: string
  summary?: string
  failed?: boolean
  incomplete?: boolean
  seconds?: number
  done: boolean
}

const TOOL_ICONS: Record<string, LucideIcon> = {
  list_log_files: Files,
  log_overview: FileText,
  read_log_chunk: FileText,
  search_logs: Search,
  compare_windows: GitCompare,
  aggregate_logs: BarChart3,
  trace_request: Route,
  decode_value: Binary,
  list_code_files: FolderTree,
  read_code_file: FileCode2,
  grep_code: ScanSearch,
  recent_changes: History,
  show_commit: GitCommitHorizontal,
  diff_refs: GitCompare,
  blame_lines: History,
  task: Bot,
  suggest_memory: Lightbulb,
}

/** 长路径只留最后两段，完整路径放在 title 里 */
function shortTarget(text: string): string {
  if (!/[\\/]/.test(text) || text.length <= 36) return text
  const parts = text.split(/[\\/]/).filter(Boolean)
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : text
}

function formatSeconds(seconds: number) {
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m${Math.round(seconds % 60)}s` : `${seconds.toFixed(1)}s`
}

/** 回答正文流式输出时 tools / draft 都不变：memo 掉，免得每个字都重画整条取证时间线 */
export const ActivityTimeline = memo(function ActivityTimeline({
  tools,
  draft,
  running,
  answering = false,
}: {
  tools: ToolActivity[]
  draft: string
  running: boolean
  /** 回答正文已经开始流式输出（直接进了助手消息，不经过草稿） */
  answering?: boolean
}) {
  // 用户没手动点过时：取证中展开；开始输出回答或跑完后自动收起，回答成为主角
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  const open = manualOpen ?? (running && !answering)
  const failed = tools.filter((t) => t.failed).length
  const incomplete = tools.some((t) => t.incomplete || (!running && !t.done))
  const current = [...tools].reverse().find((t) => !t.done)
  const headline = running
    ? draft
      ? '正在整理结论'
      : current
        ? current.note || `${current.label || current.name}${current.detail ? ` · ${shortTarget(current.detail)}` : ''}`
        : answering
          ? tools.length === 0
            ? '无需调用工具，正在直接回答'
            : `已完成 ${tools.length} 步取证`
          : '正在加载模型与工具'
    : incomplete
      ? '取证未完成'
      : '已完成取证'

  return (
    <section aria-label="取证过程" className={`relative rounded-xl border border-border bg-card shadow-card ${running ? 'beam' : ''}`}>
      <button
        type="button"
        onClick={() => setManualOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          {running ? (
            <Spinner className="h-4 w-4" />
          ) : incomplete ? (
            <CirclePause className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden />
          ) : (
            <span className="flex h-5 w-5 animate-pop items-center justify-center rounded-full bg-emerald-50 text-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-400">
              <Check className="h-3 w-3" aria-hidden />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-foreground/90">
          {running && <span className="font-medium">{answering && !current && !draft ? '正在回答 · ' : '正在取证 · '}</span>}
          <span className={running ? 'text-shimmer' : 'font-medium'}>{headline}</span>
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {tools.length} 步{failed > 0 && <span className="text-red-600 dark:text-red-400"> · {failed} 失败</span>}
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
          aria-hidden
        />
      </button>

      <Collapse open={open}>
        <div className="border-t border-border px-3.5 pb-3 pt-3">
          {tools.length === 0 && running && (
            <p className="pl-8 text-xs text-muted-foreground">{answering ? '本轮没有调用工具，回答见下方。' : '正在加载模型与工具…'}</p>
          )}
          <ol>
            {tools.map((tool, index) => (
              <Step key={tool.id} tool={tool} running={running} last={index === tools.length - 1 && !draft} />
            ))}
          </ol>
          {draft && running && (
            <div className="flex gap-3">
              <span className="flex w-5 shrink-0 justify-center pt-1.5" aria-hidden>
                <span className="motion-essential h-2 w-2 animate-pulse rounded-full bg-primary" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-muted-foreground">正在撰写结论</p>
                {/* 只显示前三行：截掉看不到的部分，草稿再长每次增量也只排版这一小段 */}
                <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[13px] leading-relaxed text-muted-foreground">
                  {visibleReport(draft).slice(0, DRAFT_PREVIEW_CHARS)}
                </p>
              </div>
            </div>
          )}
        </div>
      </Collapse>
    </section>
  )
})

const DRAFT_PREVIEW_CHARS = 600

function Step({ tool, last, running }: { tool: ToolActivity; last: boolean; running: boolean }) {
  const mcp = parseMcpToolName(tool.name)
  const Icon = mcp ? PlugZap : (TOOL_ICONS[tool.name] ?? Wrench)
  const state = tool.incomplete || (!running && !tool.done) ? 'incomplete' : !tool.done ? 'running' : tool.failed ? 'failed' : 'done'
  const iconClass =
    state === 'running'
      ? 'border-brand-200 bg-brand-50 text-brand-600 dark:border-brand-900 dark:bg-brand-950/60 dark:text-brand-300'
      : state === 'failed'
        ? 'border-red-200 bg-red-50 text-red-600 dark:border-red-900 dark:bg-red-950/50 dark:text-red-400'
        : mcp
          ? 'border-brand-200/80 bg-brand-soft text-brand-strong dark:border-brand-800/80'
          : 'border-zinc-200 bg-zinc-50 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400'

  return (
    <li className={`flex animate-message-in gap-3 ${tool.subagent ? 'pl-6' : ''}`}>
      <div className="flex w-5 shrink-0 flex-col items-center">
        <span
          key={state}
          className={`flex h-5 w-5 items-center justify-center rounded-full border ${iconClass} ${state === 'running' ? '' : 'animate-pop'}`}
        >
          {state === 'running' ? (
            <Spinner className="h-2.5 w-2.5" />
          ) : state === 'incomplete' ? (
            <CirclePause className="h-3 w-3" aria-label="未完成" />
          ) : state === 'failed' ? (
            <X className="h-3 w-3" aria-label="失败" />
          ) : (
            <Icon className="h-3 w-3" aria-hidden />
          )}
        </span>
        {!last && <span className="my-1 w-px flex-1 origin-top animate-grow-y bg-border" aria-hidden />}
      </div>

      <div className={`min-w-0 flex-1 ${last ? '' : 'pb-3'}`}>
        {tool.note && (
          <p className="line-clamp-2 text-[13px] leading-5 text-zinc-700 dark:text-zinc-200" title={tool.note}>
            {tool.note}
          </p>
        )}
        <div
          className={`flex min-w-0 items-center gap-1.5 text-xs leading-5 ${tool.note ? 'mt-0.5 text-zinc-400' : 'text-muted-foreground'}`}
        >
          {mcp ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              <span className="rounded bg-brand-soft px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-brand-strong">MCP</span>
              <span className={`font-mono ${tool.note ? '' : 'font-medium text-zinc-700 dark:text-zinc-200'}`}>
                {mcp.server}/{mcp.tool}
              </span>
            </span>
          ) : (
            <span className={`shrink-0 ${tool.note ? '' : 'font-medium text-zinc-700 dark:text-zinc-200'}`}>{tool.label || tool.name}</span>
          )}
          {tool.detail && (
            <code
              className="max-w-[45%] shrink-0 truncate rounded bg-zinc-100 px-1.5 font-mono text-xs text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
              title={tool.detail}
            >
              {shortTarget(tool.detail)}
            </code>
          )}
          {tool.summary && (
            <span className={`min-w-0 truncate ${tool.failed ? 'text-red-600 dark:text-red-400' : ''}`} title={tool.summary}>
              {tool.summary}
            </span>
          )}
          {tool.seconds !== undefined && (
            <span className="num ml-auto shrink-0 pl-2 text-[11px] text-muted-foreground">{formatSeconds(tool.seconds)}</span>
          )}
        </div>
      </div>
    </li>
  )
}

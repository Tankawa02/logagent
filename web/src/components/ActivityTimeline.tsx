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
  Sparkles,
  Search,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react'
import { memo, useId, useState } from 'react'
import { formatDuration, parseMcpToolName } from '../lib/format'
import type { ThoughtStore } from '../lib/thought'
import { StatusDot } from './StatusDot'
import { Elapsed, ThoughtLine } from './ThoughtLine'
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
  /** 开始执行的时刻（毫秒时间戳），执行中据此跳秒 */
  startedAt?: number
  /** 工具已经返回，但结果摘要要等模型下一次开口才会结算 */
  returned?: boolean
  /** 子代理正在执行的内部步骤 */
  sub?: { count: number; label: string; detail: string }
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
  run_skill_script: Sparkles,
}

/** 长路径只留最后两段，完整路径放在 title 里 */
function shortTarget(text: string): string {
  if (!/[\\/]/.test(text) || text.length <= 36) return text
  const parts = text.split(/[\\/]/).filter(Boolean)
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : text
}

function formatSeconds(seconds: number) {
  return formatDuration(seconds)
}

/** 没有思考文字可显示时，如实说明在等什么 */
function describeStatus(tools: ToolActivity[]): string {
  const pending = tools.filter((t) => !t.done && !t.returned)
  if (pending.length > 1) return `等待 ${pending.length} 个工具返回`
  if (pending.length === 1) return pending[0].name === 'task' ? '子代理正在取证' : `等待「${pending[0].label || pending[0].name}」返回`
  return tools.length === 0 ? '正在加载模型与工具' : '正在看结果，考虑下一步'
}

/** 实时文字由 ThoughtLine 自己订阅，回答和思考逐字输出时这里都不重画 */
export const ActivityTimeline = memo(function ActivityTimeline({
  tools,
  thoughts,
  startedAt,
  running,
  answering = false,
}: {
  tools: ToolActivity[]
  thoughts: ThoughtStore
  startedAt: number | null
  running: boolean
  /** 回答正文已经开始流式输出（直接进了助手消息，不经过草稿） */
  answering?: boolean
}) {
  // 用户没手动点过时：取证中展开；开始输出回答或跑完后自动收起，回答成为主角
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  const stepsId = useId()
  const open = manualOpen ?? (running && !answering)
  const failed = tools.filter((t) => t.failed).length
  const incomplete = tools.some((t) => t.incomplete || (!running && !t.done))
  const thinking = running && !answering
  const headline = thinking
    ? '正在取证'
    : running
      ? tools.length === 0
        ? '无需调用工具，正在直接回答'
        : `正在回答 · 已完成 ${tools.length} 步取证`
      : incomplete
        ? '取证未完成'
        : '已完成取证'

  return (
    <section aria-label="取证过程" className={`relative rounded-xl border border-border bg-card shadow-card ${running ? 'beam' : ''}`}>
      <button
        type="button"
        onClick={() => setManualOpen(!open)}
        aria-expanded={open}
        aria-controls={stepsId}
        className="flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          {running ? (
            <StatusDot tone="blue" live />
          ) : incomplete ? (
            <CirclePause className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden />
          ) : (
            <span className="flex h-5 w-5 animate-pop items-center justify-center rounded-full bg-emerald-50 text-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-400">
              <Check className="h-3 w-3" aria-hidden />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-foreground/90">
          <span className={running && answering ? 'text-shimmer' : 'font-medium'}>{headline}</span>
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {tools.length} 步{failed > 0 && <span className="text-red-600 dark:text-red-400"> · {failed} 失败</span>}
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
          aria-hidden
        />
      </button>

      <Collapse id={stepsId} open={open}>
        <div className={`border-t border-border px-3.5 pt-3 ${thinking ? '' : 'pb-3'} ${thinking && tools.length === 0 ? 'hidden' : ''}`}>
          {tools.length === 0 && running && answering && (
            <p className="pl-8 text-xs text-muted-foreground">本轮没有调用工具，回答见下方。</p>
          )}
          <ol>
            {tools.map((tool, index) => (
              <Step key={tool.id} tool={tool} running={running} last={index === tools.length - 1 && !thinking} />
            ))}
          </ol>
        </div>
      </Collapse>
      <Collapse open={thinking} lazy>
        <ThoughtLine store={thoughts} status={describeStatus(tools)} startedAt={thinking ? startedAt : null} />
      </Collapse>
    </section>
  )
})

const Step = memo(function Step({ tool, last, running }: { tool: ToolActivity; last: boolean; running: boolean }) {
  const mcp = parseMcpToolName(tool.name)
  const Icon = mcp ? PlugZap : (TOOL_ICONS[tool.name] ?? Wrench)
  const state =
    tool.incomplete || (!running && !tool.done) ? 'incomplete' : !tool.done && !tool.returned ? 'running' : tool.failed ? 'failed' : 'done'
  const result =
    tool.summary ||
    (state === 'running' && tool.sub ? `第 ${tool.sub.count} 步 · ${tool.sub.label}${tool.sub.detail ? ` ${tool.sub.detail}` : ''}` : '')
  const iconClass =
    state === 'running'
      ? 'border-brand-200 bg-brand-50 text-brand-600 dark:border-brand-900 dark:bg-brand-950/60 dark:text-brand-300'
      : state === 'failed'
        ? 'border-red-200 bg-red-50 text-red-600 dark:border-red-900 dark:bg-red-950/50 dark:text-red-400'
        : mcp
          ? 'border-brand-200/80 bg-brand-soft text-brand-strong dark:border-brand-800/80'
          : 'border-zinc-200 bg-zinc-50 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400'

  return (
    <li className={`grid animate-step-in grid-rows-[1fr] ${tool.subagent ? 'pl-6' : ''}`}>
      <div className="flex min-h-0 gap-3 overflow-hidden">
        <div className="flex w-5 shrink-0 flex-col items-center">
          <span
            key={state}
            className={`flex size-5 shrink-0 items-center justify-center rounded-full border ${iconClass} ${state === 'running' ? '' : 'animate-pop'}`}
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
          {!last && (
            <span
              className={`my-1 w-px flex-1 origin-top animate-grow-y bg-border ${state === 'running' ? 'rail-flow' : ''}`}
              aria-hidden
            />
          )}
        </div>

        <div className={`min-w-0 flex-1 ${last ? '' : 'pb-3'}`}>
          {tool.note && (
            <p className="line-clamp-2 text-[13px] leading-5 text-zinc-700 dark:text-zinc-200" title={tool.note}>
              {tool.note}
            </p>
          )}
          <div className={`flex min-w-0 items-center gap-1.5 text-xs leading-5 text-muted-foreground ${tool.note ? 'mt-0.5' : ''}`}>
            {mcp ? (
              <span className="inline-flex shrink-0 items-center gap-1">
                <span className="rounded bg-brand-soft px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-brand-strong">MCP</span>
                <span className="font-mono font-medium text-zinc-700 dark:text-zinc-200">
                  {mcp.server}/{mcp.tool}
                </span>
              </span>
            ) : (
              <span className={`shrink-0 font-medium ${state === 'running' ? 'text-shimmer' : 'text-zinc-700 dark:text-zinc-200'}`}>
                {tool.label || tool.name}
              </span>
            )}
            {tool.detail && (
              <code
                className="min-w-0 truncate rounded bg-zinc-100 px-1.5 font-mono text-xs text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                title={tool.detail}
              >
                {shortTarget(tool.detail)}
              </code>
            )}
            {tool.seconds !== undefined ? (
              <span className="num ml-auto shrink-0 pl-2 text-[11px] text-muted-foreground">{formatSeconds(tool.seconds)}</span>
            ) : (
              state === 'running' && tool.startedAt !== undefined && <Elapsed since={tool.startedAt} className="ml-auto pl-2" />
            )}
          </div>
          {result && (
            <div className="grid animate-step-in grid-rows-[1fr]">
              <div className="flex min-h-0 min-w-0 items-start gap-1.5 overflow-hidden text-xs leading-5">
                <span className="ml-1 h-3 w-2 shrink-0 rounded-bl border-b border-l border-zinc-300 dark:border-zinc-600" aria-hidden />
                <span
                  className={`min-w-0 truncate ${tool.failed ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}
                  title={result}
                >
                  {result}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    </li>
  )
})

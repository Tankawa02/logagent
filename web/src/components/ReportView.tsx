import {
  Check,
  ChevronDown,
  ClipboardCheck,
  Copy,
  FlaskConical,
  HelpCircle,
  Lightbulb,
  ListChecks,
  Repeat,
  Target,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import { memo, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import {
  ASSESSMENT,
  CHECK_STATUS,
  CITATION,
  CONFIDENCE,
  EVIDENCE,
  cacheHitRate,
  formatDuration,
  formatGenerated,
  formatUsd,
  parseMcpSource,
  splitPath,
  visibleReport,
} from '../lib/format'
import { useCopy } from '../lib/hooks'
import { findTimes, useTimeJump } from '../lib/time-jump'
import type { Evidence, EvidenceCheck, EvidenceItem, EvidenceRepair, Issue, SimilarCase, SourceTarget, TurnPayload } from '../lib/types'
import { comparisonOf, taskMode } from '../lib/tasks'
import { ChangeStats } from './ChangeRange'
import { Markdown } from './Markdown'
import { Badge, Collapse, ErrorBox, Notice } from './ui'

function itemFor(check: EvidenceCheck | null, issue: number, index: number): EvidenceItem | undefined {
  return check?.items.find((it) => it.issue === issue && it.index === index)
}

/** 行号偏移时跳到核对出的真实位置；对不上的证据仍然打开所引行，方便人工判断 */
function targetFor(evidence: Evidence, item?: EvidenceItem): SourceTarget {
  return {
    source: evidence.source,
    start: item?.actual_start ?? evidence.line_start,
    end: item?.actual_end ?? evidence.line_end,
    excerpt: evidence.excerpt,
  }
}

/** 本轮报告里所有证据的原文位置，按问题、证据顺序排列；原文面板用它做上一条 / 下一条 */
export function evidenceTargets(payload: TurnPayload | undefined | null): (SourceTarget & { evidenceKey: string })[] {
  const analysis = payload?.analysis
  if (!analysis) return []
  return analysis.issues.flatMap((issue, i) =>
    issue.evidence.map((evidence, j) => ({
      ...targetFor(evidence, itemFor(payload.evidence_check, i + 1, j + 1)),
      evidenceKey: `${i + 1}-${j + 1}`,
    })),
  )
}

export const ReportView = memo(function ReportView({
  payload,
  activeEvidence,
  onOpen,
}: {
  payload: TurnPayload
  activeEvidence?: string
  onOpen: (target: SourceTarget) => void
}) {
  const analysis = payload.analysis
  const comparison = comparisonOf(payload.settings)
  const check = payload.evidence_check
  const report = visibleReport(payload.report || '')
  const cacheRate = cacheHitRate(payload.usage)

  return (
    <div className="@container space-y-6 p-4 sm:p-5">
      <header className="space-y-2.5">
        <p className="text-pretty font-heading text-lg font-semibold leading-snug tracking-tight text-foreground">{payload.question}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          {analysis && (
            <Badge dot tone={ASSESSMENT[analysis.assessment].tone}>
              {ASSESSMENT[analysis.assessment].label}
            </Badge>
          )}
          {analysis && <Badge>模型自评 {CONFIDENCE[analysis.confidence]}</Badge>}
          {check && (
            <Badge dot tone={CHECK_STATUS[check.status].tone} title={check.error}>
              {CHECK_STATUS[check.status].label}
              <span className="num">
                {check.verified + check.shifted}/{check.total}
              </span>
            </Badge>
          )}
          {payload.status !== 'ok' && (
            <Badge tone={payload.status === 'interrupted' ? 'amber' : 'red'}>{payload.status === 'interrupted' ? '已中断' : '出错'}</Badge>
          )}
          {payload.budget_hit && <Badge tone="amber">触达 tokens 预算</Badge>}
          {payload.structured_source === 'extracted' && (
            <Badge title="模型没有写出合格的结构化附录，正文写完后单独抽取了一次">附录由补抽生成</Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
          <span className="num">{formatGenerated(payload.generated_at)}</span>
          <span className="font-mono">{payload.model}</span>
          {payload.provenance !== 'legacy_unknown' && (
            <>
              <span>耗时 {formatDuration(payload.elapsed_seconds)}</span>
              <span>工具 {payload.tool_calls.length} 次</span>
              <span>tokens {(payload.usage.total ?? 0).toLocaleString()}</span>
              {cacheRate != null && cacheRate > 0 && <span>缓存命中 {Math.round(cacheRate * 100)}%</span>}
              {payload.cost && (
                <span title={payload.cost.complete ? undefined : '部分调用的模型价格未知，未计入'}>
                  费用 {formatUsd(payload.cost.usd)}
                  {payload.cost.usd != null && !payload.cost.complete && '+'}
                </span>
              )}
            </>
          )}
        </div>
      </header>

      {payload.status === 'error' && payload.error && <ErrorBox error={payload.error} />}
      {payload.evidence_repair?.adopted && <RepairNote repair={payload.evidence_repair} />}
      {payload.similar_cases && payload.similar_cases.length > 0 && <SimilarCases cases={payload.similar_cases} />}

      {comparison && <ChangeStats value={comparison} />}
      {!analysis && taskMode(payload.settings) === 'diagnose' && (
        <Notice tone="amber">
          结构化数据不可用（{payload.structured_status === 'invalid' ? '附录格式不合法' : '模型没有输出附录'}），
          以下为原始回答，异常状态无法自动判定。
        </Notice>
      )}

      {analysis && (
        <>
          <section
            aria-labelledby="conclusion-heading"
            className="relative isolate overflow-hidden rounded-2xl border border-primary/25 bg-brand-soft/50 p-4 shadow-card"
          >
            <span className="ambient-glow -right-40 -top-40 h-96 w-[36rem]" aria-hidden />
            <h3 id="conclusion-heading" className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-brand-strong">
              <Target className="h-3.5 w-3.5" aria-hidden />
              结论
            </h3>
            <p className={`text-pretty text-base font-medium leading-7 text-foreground ${PROSE}`}>
              <RichText text={analysis.conclusion} onOpen={onOpen} />
            </p>
            {analysis.impact && (
              <p className={`mt-3 border-t border-primary/15 pt-3 text-sm leading-relaxed text-foreground/80 ${PROSE}`}>
                <span className="mr-1.5 font-medium text-foreground">影响范围</span>
                <RichText text={analysis.impact} onOpen={onOpen} />
              </p>
            )}
          </section>
          {analysis.next_steps.length > 0 && (
            <Section title="下一步" icon={ListChecks}>
              <ol className="space-y-2">
                {analysis.next_steps.map((step, i) => (
                  <li key={i} className="flex gap-2.5 text-sm leading-relaxed text-foreground/85">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand-soft text-[11px] font-semibold tabular-nums text-brand-strong ring-1 ring-inset ring-primary/20">
                      {i + 1}
                    </span>
                    <span className={PROSE}>
                      <RichText text={step} onOpen={onOpen} />
                    </span>
                  </li>
                ))}
              </ol>
            </Section>
          )}
          {analysis.issues.map((issue, i) => (
            <IssueCard key={i} issue={issue} number={i + 1} check={check} activeEvidence={activeEvidence} onOpen={onOpen} />
          ))}
          {analysis.open_questions.length > 0 && (
            <Section title="分析待确认项" icon={HelpCircle}>
              <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-foreground/80">
                {analysis.open_questions.map((item, i) => (
                  <li key={i} className={PROSE}>
                    <RichText text={item} onOpen={onOpen} />
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}

      {analysis ? (
        <Collapsible title="完整分析与推导">
          <Markdown text={report || '_（没有生成报告内容）_'} onOpen={onOpen} />
        </Collapsible>
      ) : (
        <Markdown text={report || '_（没有生成报告内容）_'} onOpen={onOpen} />
      )}

      {payload.tool_calls.length > 0 && (
        <Collapsible title={`取证过程（${payload.tool_calls.length} 次工具调用）`}>
          <ol className="space-y-1 text-xs">
            {payload.tool_calls.map((tool, i) => (
              <li key={i} className="flex items-baseline gap-2">
                <span
                  className={`max-w-[45%] shrink-0 truncate font-mono ${tool.failed ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}
                  title={tool.name}
                >
                  {tool.subagent ? `↳ ${tool.name}` : tool.name}
                </span>
                <span className="min-w-0 flex-1 truncate text-foreground/80" title={tool.summary}>
                  {tool.note ? `${tool.note} — ` : ''}
                  {tool.summary}
                </span>
                <span className="num shrink-0 text-muted-foreground">{tool.seconds.toFixed(1)}s</span>
              </li>
            ))}
          </ol>
        </Collapsible>
      )}
    </div>
  )
})

function IssueCard({
  issue,
  number,
  check,
  activeEvidence,
  onOpen,
}: {
  issue: Issue
  number: number
  check: EvidenceCheck | null
  activeEvidence?: string
  onOpen: (target: SourceTarget) => void
}) {
  return (
    <article className="overflow-hidden rounded-2xl border border-border bg-card shadow-card">
      <header className="space-y-3 border-b border-border bg-muted/30 p-4">
        <h3 className="flex items-start gap-2.5 text-[15px] font-semibold leading-snug text-zinc-900 dark:text-zinc-50">
          <span className="mt-px flex h-6 shrink-0 items-center rounded-md bg-zinc-100 px-1.5 text-xs font-semibold tabular-nums text-zinc-700 ring-1 ring-inset ring-zinc-200 dark:bg-zinc-900 dark:text-zinc-200 dark:ring-zinc-700">
            问题 {number}
          </span>
          <span className={`text-pretty ${PROSE}`}>{issue.title}</span>
        </h3>
        <dl className="grid gap-x-6 gap-y-3 @lg:grid-cols-2">
          <div className="min-w-0">
            <dt className="micro-label">现象</dt>
            <dd className={`mt-1 text-sm leading-relaxed text-zinc-800 dark:text-zinc-200 ${PROSE}`}>
              <RichText text={issue.symptoms} onOpen={onOpen} />
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="micro-label">影响</dt>
            <dd className={`mt-1 text-sm leading-relaxed text-zinc-800 dark:text-zinc-200 ${PROSE}`}>
              <RichText text={issue.impact} onOpen={onOpen} />
            </dd>
          </div>
        </dl>
      </header>

      <div className="space-y-6 p-4">
        <Section title="根因假设" icon={Lightbulb}>
          <ol className="divide-y divide-border">
            {issue.root_cause_hypotheses.map((h, k) => (
              <Hypothesis
                key={k}
                index={k + 1}
                explanation={h.explanation}
                reasoning={h.reasoning}
                confidence={h.confidence}
                onOpen={onOpen}
              />
            ))}
            {!issue.root_cause_hypotheses.length && <li className="text-sm text-zinc-400">待确认 / 暂无信息</li>}
          </ol>
        </Section>

        <Section title={`证据（${issue.evidence.length}）`} icon={ClipboardCheck}>
          <div className="space-y-2">
            {issue.evidence.map((evidence, j) => (
              <EvidenceCard
                key={j}
                evidence={evidence}
                item={itemFor(check, number, j + 1)}
                active={activeEvidence === `${number}-${j + 1}`}
                onOpen={(target) => onOpen({ ...target, evidenceKey: `${number}-${j + 1}` })}
              />
            ))}
            {!issue.evidence.length && <p className="text-sm text-zinc-400">没有给出证据</p>}
          </div>
        </Section>

        <div className="grid gap-x-6 gap-y-5 border-t border-border pt-5 @lg:grid-cols-2">
          <ActionBlock title="处理建议" icon={Wrench} accent="emerald" items={issue.recommendations} onOpen={onOpen} />
          <ActionBlock title="验证方法" icon={FlaskConical} accent="brand" items={issue.verification_steps} onOpen={onOpen} />
          <ActionBlock title="复现条件" icon={Repeat} accent="zinc" items={issue.reproduction_conditions} onOpen={onOpen} />
          <ActionBlock title="待确认项" icon={HelpCircle} accent="amber" items={issue.open_questions} onOpen={onOpen} />
        </div>
      </div>
    </article>
  )
}

const CONFIDENCE_TONE = {
  high: 'blue',
  medium: 'amber',
  low: 'gray',
} as const

/** 模型的推理通常是一长段用「；」串起来的多条依据，拆成要点更好读 */
function splitPoints(text: string): string[] {
  return text
    .split(/[；;]\s*|\n+/)
    .map((t) => t.trim().replace(/[。.]$/, ''))
    .filter(Boolean)
}

function Hypothesis({
  index,
  explanation,
  reasoning,
  confidence,
  onOpen,
}: {
  index: number
  explanation: string
  reasoning: string
  confidence: keyof typeof CONFIDENCE_TONE
  onOpen?: (target: SourceTarget) => void
}) {
  const tone = CONFIDENCE_TONE[confidence] ?? CONFIDENCE_TONE.low
  const points = splitPoints(reasoning)
  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">假设 {index}</span>
          <Badge tone={tone}>可信度 {CONFIDENCE[confidence]}</Badge>
        </div>
        <p className={`text-pretty text-[15px] font-medium leading-7 text-zinc-900 dark:text-zinc-50 ${PROSE}`}>
          <RichText text={explanation} onOpen={onOpen} />
        </p>
        {points.length > 0 && (
          <div className="pt-1">
            <p className="mb-1 text-xs font-medium text-zinc-500 dark:text-zinc-400">依据</p>
            <ul className="space-y-1.5">
              {points.map((point, i) => (
                <li key={i} className="flex gap-2 text-sm leading-relaxed text-foreground/85">
                  <span className="mt-[10px] size-1 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden />
                  <span className={PROSE}>
                    <RichText text={point} onOpen={onOpen} />
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </li>
  )
}

const ACCENT = {
  emerald: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300',
  brand: 'bg-brand-50 text-brand-700 dark:bg-brand-950/50 dark:text-brand-300',
  zinc: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300',
  amber: 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300',
} as const

function ActionBlock({
  title,
  icon: Icon,
  accent,
  items,
  onOpen,
}: {
  title: string
  icon: LucideIcon
  accent: keyof typeof ACCENT
  items: string[]
  onOpen?: (target: SourceTarget) => void
}) {
  return (
    <section className="min-w-0">
      <h4 className="mb-2.5 flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
        <span className={`flex h-6 w-6 items-center justify-center rounded-md ${ACCENT[accent]}`}>
          <Icon className="h-3.5 w-3.5" aria-hidden />
        </span>
        {title}
      </h4>
      {items.length ? (
        <ul className="space-y-2">
          {items.map((item, i) => (
            <li key={i} className="flex gap-2 text-sm leading-relaxed text-foreground/85">
              <span className="mt-[10px] size-1 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden />
              <span className={PROSE}>
                <RichText text={item} onOpen={onOpen} />
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-zinc-500 dark:text-zinc-400">待确认 / 暂无信息</p>
      )}
    </section>
  )
}

/** 报告正文容器：模型常写出 A/B 类名、长 URL 这类没有空格的长串，必须允许任意位置断行，否则会撑出卡片 */
const PROSE = 'min-w-0 [overflow-wrap:anywhere]'

/** 行内反引号代码段优先剥离反引号；普通文本里的 文件:行号、a.b()、FOO_BAR、key=value 也会用等宽高亮 */
const INLINE_CODE = /`([^`\n]+)`/g
const TOKEN =
  /([\w$-]+(?:\.[\w$-]+)*\.[A-Za-z]{1,6}:\d+(?:-\d+)?|日志[:：]\d+(?:-\d+)?|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(\)|[A-Za-z_][\w.]*\s?(?:==|!=|=)\s?[\w.-]+|\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b)/g

function renderToken(raw: string, key: string, onOpen?: (target: SourceTarget) => void, onTime?: ((at: string) => void) | null) {
  const trimmed = raw.trim()
  const times = findTimes(trimmed)
  if (times.length === 1 && times[0].text === trimmed) {
    if (onTime) {
      const jump = () => onTime(times[0].value)
      return (
        <span
          key={key}
          role="button"
          tabIndex={0}
          onClick={jump}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              jump()
            }
          }}
          title={`在时间线中定位 ${times[0].value.replace('T', ' ')}`}
          className="mx-0.5 cursor-pointer rounded-sm font-mono text-[0.85em] text-inherit underline decoration-dotted decoration-brand-400 underline-offset-[3px] outline-none hover:bg-brand-soft hover:text-brand-strong focus-visible:ring-2 focus-visible:ring-ring"
        >
          {trimmed}
        </span>
      )
    }
    return (
      <code
        key={key}
        className="mx-0.5 rounded bg-muted px-1 py-px font-mono text-[0.85em] text-foreground [box-decoration-break:clone] [overflow-wrap:anywhere]"
      >
        {raw}
      </code>
    )
  }
  if (onOpen) {
    const match = CITATION.exec(trimmed)
    if (match && match[1] !== '日志') {
      const start = Number(match[2])
      const end = match[3] ? Number(match[3]) : start
      const open = () => onOpen({ source: match[1], start, end })
      return (
        <span
          key={key}
          role="button"
          tabIndex={0}
          onClick={open}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              open()
            }
          }}
          title={`在右侧查看原文：${trimmed}`}
          className="mx-0.5 cursor-pointer rounded bg-brand-soft px-1 py-px font-mono text-[0.85em] text-brand-strong underline decoration-brand-300 underline-offset-2 outline-none [box-decoration-break:clone] [overflow-wrap:anywhere] hover:bg-brand-100 focus-visible:ring-2 focus-visible:ring-ring dark:decoration-brand-700 dark:hover:bg-brand-900/60"
        >
          {trimmed}
        </span>
      )
    }
    if (parseMcpSource(trimmed)) {
      const open = () => onOpen({ source: trimmed, start: 1, end: 1 })
      return (
        <span
          key={key}
          role="button"
          tabIndex={0}
          onClick={open}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              open()
            }
          }}
          title={`在右侧查看 MCP 调用原文：${trimmed}`}
          className="mx-0.5 cursor-pointer rounded bg-brand-soft px-1 py-px font-mono text-[0.85em] text-brand-strong underline decoration-brand-300 underline-offset-2 outline-none [box-decoration-break:clone] [overflow-wrap:anywhere] hover:bg-brand-100 focus-visible:ring-2 focus-visible:ring-ring dark:decoration-brand-700 dark:hover:bg-brand-900/60"
        >
          {trimmed}
        </span>
      )
    }
  }
  return (
    <code
      key={key}
      className="mx-0.5 rounded bg-zinc-100 px-1 py-px font-mono text-[0.85em] text-zinc-800 [box-decoration-break:clone] [overflow-wrap:anywhere] dark:bg-zinc-800 dark:text-zinc-200"
    >
      {raw}
    </code>
  )
}

function RichText({ text, onOpen }: { text: string; onOpen?: (target: SourceTarget) => void }) {
  const onTime = useTimeJump()
  const jump = onOpen ? onTime : null
  const segments = text.split(INLINE_CODE)
  return (
    <>
      {segments.map((seg, i) => {
        if (i % 2 === 1) return renderToken(seg, `c-${i}`, onOpen, jump)
        const parts = seg.split(TOKEN)
        return parts.map((part, j) => (j % 2 === 1 ? renderToken(part, `t-${i}-${j}`, onOpen, jump) : part))
      })}
    </>
  )
}

function EvidenceCard({
  evidence,
  item,
  active,
  onOpen,
}: {
  evidence: Evidence
  item?: EvidenceItem
  active: boolean
  onOpen: (target: SourceTarget) => void
}) {
  const status = item ? EVIDENCE[item.status] : null
  const range = `${evidence.line_start}${evidence.line_end !== evidence.line_start ? `-${evidence.line_end}` : ''}`
  const mcp = parseMcpSource(evidence.source)
  const { dir, name } = splitPath(evidence.source)
  const { state, copy } = useCopy()
  const card = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  // 从原文「返回报告」时报告是重新挂载的：把刚才看的那条证据滚回视野中间；
  // 报告一直在场时（只读模式并排显示）只做最小滚动，避免页面乱跳
  useEffect(() => {
    const first = !mounted.current
    mounted.current = true
    if (!active || !card.current) return
    card.current.scrollIntoView({ block: first ? 'center' : 'nearest' })
  }, [active])
  return (
    <div
      ref={card}
      className={`scroll-my-4 overflow-hidden rounded-xl border bg-card transition-[border-color,box-shadow,background-color] duration-200 ${
        active
          ? 'border-brand-400 bg-brand-50/60 ring-1 ring-brand-300 dark:border-brand-700 dark:bg-brand-950/30 dark:ring-brand-800'
          : 'border-border hover:border-primary/40 hover:shadow-lift'
      }`}
    >
      {/* 只有标题行可点：摘录区留给用户选中、复制文字 */}
      <button
        type="button"
        onClick={() => onOpen(targetFor(evidence, item))}
        aria-current={active ? 'true' : undefined}
        title={`${evidence.source}:${range}`}
        className="group flex w-full flex-wrap items-start justify-between gap-x-2 gap-y-1 px-3 pb-1 pt-2 text-left transition-colors hover:bg-accent/50"
      >
        <span className="min-w-0 flex-1">
          {mcp ? (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <Badge tone="blue">MCP</Badge>
              <span className="font-mono text-xs font-semibold leading-5 text-brand-strong [overflow-wrap:anywhere] group-hover:underline">
                {mcp.tool ? `${mcp.server}/${mcp.tool}` : mcp.server}
              </span>
            </span>
          ) : (
            <>
              <span className="block font-mono text-xs font-semibold leading-5 text-brand-strong [overflow-wrap:anywhere] group-hover:underline">
                {name}:{range}
              </span>
              {dir && <span className="block truncate font-mono text-xs leading-4 text-muted-foreground">{dir}</span>}
            </>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {status && (
            <Badge tone={status.tone} title={item?.note}>
              {status.mark} {status.label}
            </Badge>
          )}
          <span className="whitespace-nowrap text-xs leading-5 text-muted-foreground group-hover:text-brand-strong">
            {mcp ? '查看调用原文 →' : '查看原文 →'}
          </span>
        </span>
      </button>
      {item?.note && <p className="px-3 pt-1 text-xs leading-5 text-muted-foreground">{item.note}</p>}
      <div className="group/excerpt relative mx-3 my-2">
        <pre className="max-h-40 select-text overflow-auto whitespace-pre-wrap rounded bg-muted/60 py-1.5 pl-2 pr-16 font-mono text-xs leading-5 text-foreground/85 [overflow-wrap:anywhere]">
          {evidence.excerpt}
        </pre>
        <button
          type="button"
          onClick={() => void copy(evidence.excerpt)}
          aria-label="复制摘录"
          className="absolute right-1.5 top-1.5 flex items-center gap-1 rounded-md bg-card/90 px-1.5 py-0.5 text-[11px] text-muted-foreground opacity-0 shadow-xs ring-1 ring-inset ring-border outline-none transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/excerpt:opacity-100 [@media(hover:none)]:opacity-100"
        >
          {state === 'copied' ? <Check className="size-3 animate-pop" aria-hidden /> : <Copy className="size-3" aria-hidden />}
          {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制'}
        </button>
      </div>
    </div>
  )
}

function RepairNote({ repair }: { repair: EvidenceRepair }) {
  const parts: string[] = []
  const lines = (repair.shifted_fixed ?? 0) + (repair.relocated ?? 0)
  if (lines) parts.push(`校正行号 ${lines} 条`)
  if (repair.model_fixed) parts.push(`对照原文修正摘录 ${repair.model_fixed} 条`)
  if (repair.dropped) parts.push(`移除无法对应原文的证据 ${repair.dropped} 条`)
  if (parts.length === 0) return null
  return (
    <p className="rounded-xl border border-border bg-muted/50 px-3.5 py-2 text-xs leading-5 text-muted-foreground">
      证据已自动修正：{parts.join('，')}。下方核对结果是修正后的状态。
    </p>
  )
}

function SimilarCases({ cases }: { cases: SimilarCase[] }) {
  return (
    <details className="rounded-xl border border-border bg-card/60 px-3.5 py-2 text-sm">
      <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
        参考了 {cases.length} 个历史相似案例
      </summary>
      <ul className="mt-2 space-y-2">
        {cases.map((c) => (
          <li key={`${c.session}-${c.turn}`} className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Link
                to="/sessions/$name"
                params={{ name: c.session }}
                search={{ turn: c.turn, panel: 'report' }}
                className="font-medium text-foreground underline-offset-2 hover:underline"
              >
                {c.title || c.session}
              </Link>
              {c.confirmed && <Badge tone="green">已确认</Badge>}
              {c.correction && <Badge tone="amber">有纠正</Badge>}
              <span className="text-xs text-muted-foreground">{c.matched.slice(0, 2).join(' · ')}</span>
            </div>
            <p className={`text-xs leading-5 text-muted-foreground ${PROSE}`}>{c.correction ? `纠正：${c.correction}` : c.conclusion}</p>
          </li>
        ))}
      </ul>
    </details>
  )
}

function Section({ title, icon: Icon, children }: { title: string; icon?: LucideIcon; children: ReactNode }) {
  return (
    <section className="space-y-2.5">
      <h4 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
        {Icon && <Icon className="size-4 text-muted-foreground" aria-hidden />}
        {title}
      </h4>
      {children}
    </section>
  )
}

function Collapsible({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-sm font-medium text-foreground/90 transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span>{title}</span>
        <span className="inline-flex shrink-0 items-center gap-1 text-xs font-normal text-muted-foreground">
          {open ? '收起' : '展开'}
          <ChevronDown
            className={`h-4 w-4 transition-transform duration-200 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
            aria-hidden
          />
        </span>
      </button>
      <Collapse id={panelId} open={open} lazy>
        <div className="border-t border-border px-4 py-3">{children}</div>
      </Collapse>
    </div>
  )
}

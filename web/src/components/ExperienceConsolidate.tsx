import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Combine, GitMerge, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../lib/api'
import { shortModel } from '../lib/format'
import { useModal } from '../lib/hooks'
import type { ConsolidationProposal, ConsolidationResult, ExperienceIndex } from '../lib/types'
import { ExperienceDraftFields, type ExperienceDraft } from './ExperienceDraftFields'
import { useToast } from './Feedback'
import { usePresenceProps } from './Presence'
import { Select } from './Select'
import { Badge, Button, Card, CardHeader, Empty, ErrorBox, Spinner } from './ui'

const GLOBAL = '__global__'
const STATUS_TONE = { candidate: 'amber', active: 'green', retired: 'gray', promoted: 'blue' } as const
const STATUS_LABEL = { candidate: '候选', active: '生效', retired: '已淘汰', promoted: '已提升为 skill' } as const

type ScopeOption = { value: string; label: string; count: number }

export function consolidateScopeOptions(index: ExperienceIndex): ScopeOption[] {
  const live = index.entries.filter((e) => e.status === 'candidate' || e.status === 'active')
  const options: ScopeOption[] = [
    { value: GLOBAL, label: '全局', count: live.filter((e) => e.project === null).length },
    ...index.projects.map((p) => ({ value: p.key, label: p.label, count: live.filter((e) => e.project === p.key).length })),
  ]
  return options.filter((o) => o.count >= 2)
}

function ProposalCard({
  proposal,
  model,
  position,
  onDone,
}: {
  proposal: ConsolidationProposal
  model: string
  position: number
  onDone: () => void
}) {
  const client = useQueryClient()
  const toast = useToast()
  const [draft, setDraft] = useState<ExperienceDraft>({ title: proposal.title, trigger: proposal.trigger, strategy: proposal.strategy })
  const merge = useMutation({
    mutationFn: () =>
      api.mergeExperience({
        keep: proposal.keep,
        ids: proposal.ids,
        title: draft.title.trim(),
        trigger: draft.trigger.trim(),
        strategy: draft.strategy.trim(),
        reason: proposal.reason,
        model,
      }),
    onSuccess: (entry) => {
      void client.invalidateQueries({ queryKey: ['experience'] })
      toast(`已合并为 E${entry.id}，其余 ${proposal.ids.length - 1} 条转为已淘汰`)
      onDone()
    },
  })
  const absorbed = proposal.ids.filter((id) => id !== proposal.keep)
  const ready = draft.title.trim() && draft.strategy.trim()

  return (
    <li className="space-y-3 py-4 first:pt-2 last:pb-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="gray" size="xs">
          建议 {position}
        </Badge>
        <span className="text-sm font-medium text-foreground">{proposal.reason}</span>
      </div>
      {proposal.shared_step && (
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground/80">共同的排查动作：</span>
          {proposal.shared_step}
        </p>
      )}
      <ul className="space-y-1.5" aria-label="将被合并的经验">
        {proposal.members.map((member) => (
          <li
            key={member.id}
            className="flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs"
          >
            <span className="font-mono text-muted-foreground">E{member.id}</span>
            <Badge tone={STATUS_TONE[member.status]} size="xs">
              {STATUS_LABEL[member.status]}
            </Badge>
            {member.id === proposal.keep && (
              <Badge tone="blue" size="xs">
                保留
              </Badge>
            )}
            <span className="min-w-0 flex-1 break-words font-medium text-foreground">{member.title}</span>
            <span className="tabular-nums text-muted-foreground">
              有用 {member.helpful} · 误导 {member.harmful}
            </span>
            <p className="basis-full break-words text-muted-foreground">
              适用：{member.trigger || '通用'}｜{member.strategy}
            </p>
          </li>
        ))}
      </ul>
      <div className="rounded-xl border border-primary/25 bg-brand-soft/35 p-3.5">
        <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-brand-strong">
          <GitMerge className="size-3.5" aria-hidden />
          合并后（可修改）
        </p>
        <ExperienceDraftFields draft={draft} onChange={setDraft} idPrefix={`consolidate-${proposal.keep}`} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="xs" disabled={!ready || merge.isPending} onClick={() => merge.mutate()}>
          {merge.isPending ? <Spinner className="size-3" /> : <GitMerge className="size-3.5" aria-hidden />}
          合并
        </Button>
        <Button size="xs" disabled={merge.isPending} onClick={onDone}>
          <X className="size-3.5" aria-hidden />
          忽略
        </Button>
        <span className="text-xs text-muted-foreground">
          保留 E{proposal.keep}（{proposal.status === 'active' ? '生效' : '候选'}），票数累加；
          {absorbed.map((id) => `E${id}`).join('、')} 转为已淘汰，来历里可追溯。
        </span>
      </div>
      {merge.error && <ErrorBox error={merge.error} />}
    </li>
  )
}

function ConsolidateBody({ index }: { index: ExperienceIndex }) {
  const options = consolidateScopeOptions(index)
  const [scope, setScope] = useState(options[0]?.value ?? GLOBAL)
  const [resultState, setResultState] = useState<{ runId: number; scope: string; data: ConsolidationResult } | null>(null)
  const [dismissed, setDismissed] = useState<Set<number>>(new Set())
  const runIdRef = useRef(0)
  const selected = options.some((o) => o.value === scope) ? scope : (options[0]?.value ?? GLOBAL)
  const selectedRef = useRef(selected)
  selectedRef.current = selected

  const analyze = useMutation({
    mutationFn: async (target: string) => {
      const runId = ++runIdRef.current
      const data = await api.consolidateExperience(target === GLOBAL ? null : target)
      return { runId, target, data }
    },
    onSuccess: ({ runId, target, data }) => {
      // 仅接收与当前请求序号和范围匹配的结果，避免切换范围后的慢请求错写到新范围下
      if (runId !== runIdRef.current || target !== selectedRef.current) return
      setResultState({ runId, scope: target, data })
      setDismissed(new Set())
    },
  })

  if (options.length === 0) {
    return <Empty>当前没有同一范围下达到 2 条以上的候选或生效经验，无需精简合并。</Empty>
  }

  const result = resultState && resultState.scope === selected ? resultState.data : null
  const resultRunId = resultState && resultState.scope === selected ? resultState.runId : 0
  const pending = result?.proposals.filter((p) => !dismissed.has(p.keep)) ?? []

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-48 flex-1 space-y-1">
          <label htmlFor="consolidate-scope" className="text-xs font-medium text-muted-foreground">
            排查范围
          </label>
          <Select
            id="consolidate-scope"
            value={selected}
            disabled={analyze.isPending}
            onChange={(value) => {
              setScope(value)
              setResultState(null)
            }}
            options={options.map((o) => ({ value: o.value, label: o.label, hint: `${o.count} 条候选 / 生效`, title: o.value }))}
          />
        </div>
        <Button variant="primary" disabled={analyze.isPending} onClick={() => analyze.mutate(selected)}>
          {analyze.isPending ? <Spinner className="size-3.5" /> : <Combine className="size-3.5" aria-hidden />}
          {analyze.isPending ? '分析中…' : '找出同类经验'}
        </Button>
      </div>
      {analyze.error && <ErrorBox error={analyze.error} />}

      {result && (
        <div className="border-t border-border pt-3">
          <p className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
            检查了 {result.scanned} 条，建议合并 {result.proposals.length} 组
            {result.model && <span className="font-mono"> · {shortModel(result.model)}</span>}
          </p>
          {pending.length === 0 ? (
            <Empty>{result.proposals.length ? '这一批建议都处理完了。' : '没有发现可以合并的同类经验。'}</Empty>
          ) : (
            <ul className="mt-2 divide-y divide-border">
              {pending.map((proposal) => (
                <ProposalCard
                  key={`${resultRunId}-${proposal.keep}`}
                  proposal={proposal}
                  model={result.model}
                  position={result.proposals.indexOf(proposal) + 1}
                  onDone={() => setDismissed((prev) => new Set(prev).add(proposal.keep))}
                />
              ))}
            </ul>
          )}
          {result.rejected.length > 0 && (
            <details className="mt-2 text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none">{result.rejected.length} 组建议未通过检查，已丢弃</summary>
              <ul className="mt-1.5 list-disc space-y-0.5 pl-5">
                {result.rejected.map((reason, i) => (
                  <li key={i}>{reason}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </div>
  )
}

/** 弹窗形态的 AI 精简合并工具：从经验页顶栏触发，不打断主列表阅读 */
export function ExperienceConsolidateModal({ index, onClose }: { index: ExperienceIndex; onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null)
  const onKeyDown = useModal(dialog, onClose)
  const presence = usePresenceProps()

  return createPortal(
    <div
      {...presence}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px] animate-backdrop-in motion-reduce:animate-none sm:p-4"
      onMouseDown={onClose}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="exp-consolidate-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[86dvh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none animate-dialog-in motion-reduce:animate-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 id="exp-consolidate-title" className="flex items-center gap-2 text-base font-semibold text-foreground">
              <Combine className="size-4 text-brand-strong" aria-hidden />
              AI 精简合并
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              让收尾模型找出同一范围里讲同一类故障的经验，起草合并方案；只给建议，逐条确认后才会合并。
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" onClick={onClose} aria-label="关闭">
            <X className="size-4" aria-hidden />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <ConsolidateBody index={index} />
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function ExperienceConsolidate({ index }: { index: ExperienceIndex }) {
  if (consolidateScopeOptions(index).length === 0) return null
  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-1.5">
            <Combine className="size-4 text-brand-strong" aria-hidden />
            精简经验库
          </span>
        }
      />
      <div className="px-4 py-4">
        <p className="mb-3 text-pretty text-sm text-muted-foreground">
          让收尾模型找出同一范围里讲同一类故障的经验，起草合并后的内容。只给建议，逐条确认后才会合并。
        </p>
        <ConsolidateBody index={index} />
      </div>
    </Card>
  )
}

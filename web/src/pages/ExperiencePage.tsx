import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  Archive,
  Check,
  Combine,
  History,
  Lightbulb,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { consolidateScopeOptions, ExperienceConsolidateModal } from '../components/ExperienceConsolidate'
import { ExperienceDraftFields as DraftFields, type ExperienceDraft as Draft } from '../components/ExperienceDraftFields'
import { ExperienceHistory } from '../components/ExperienceHistory'
import { useConfirm, useToast } from '../components/Feedback'
import { ListMotion } from '../components/ListMotion'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../components/Menu'
import { Presence, usePresenceProps } from '../components/Presence'
import { ScopeMenu } from '../components/ScopeMenu'
import { SegmentThumb } from '../components/SegmentThumb'
import { TopBar, TopBarTitle } from '../components/TopBar'
import { Badge, Button, EmptyState, ErrorBox, inputClass, ListSkeleton, Notice, Spinner } from '../components/ui'
import { api } from '../lib/api'
import { formatDay } from '../lib/day'
import { useModal } from '../lib/hooks'
import { invalidateSettings } from '../lib/query-keys'
import { isComposingEvent } from '../lib/shortcuts'
import type { ExperienceIndex, ExperienceItem } from '../lib/types'

const ALL_SCOPES = '__all__'
const GLOBAL = '__global__'
const ORIGIN_LABEL: Record<string, string> = { eval: '离线评测', online: '在线复盘', manual: '手动添加' }

type FilterTab = 'all' | 'candidate' | 'active' | 'archived'

function useRefresh() {
  const client = useQueryClient()
  return () => void client.invalidateQueries({ queryKey: ['experience'] })
}

function AddExperienceModal({ index, onClose }: { index: ExperienceIndex; onClose: () => void }) {
  const refresh = useRefresh()
  const toast = useToast()
  const dialog = useRef<HTMLFormElement>(null)
  const onKeyDown = useModal(dialog, onClose)
  const presence = usePresenceProps()
  const [draft, setDraft] = useState<Draft>({ title: '', trigger: '', strategy: '' })
  const [scope, setScope] = useState(GLOBAL)

  const save = useMutation({
    mutationFn: () =>
      api.addExperience({
        title: draft.title.trim(),
        trigger: draft.trigger.trim() || '通用',
        strategy: draft.strategy.trim(),
        project: scope === GLOBAL ? null : scope,
      }),
    onSuccess: (result) => {
      refresh()
      toast(result.created ? '已添加并生效' : '与已有经验相似，已合并')
      onClose()
    },
  })
  const ready = Boolean(draft.title.trim() && draft.strategy.trim())
  const submit = () => {
    if (ready && !save.isPending) save.mutate()
  }

  return createPortal(
    <div
      {...presence}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px] animate-backdrop-in motion-reduce:animate-none sm:p-4"
      onMouseDown={onClose}
    >
      <form
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="exp-new-title"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isComposingEvent(e)) {
            e.preventDefault()
            submit()
            return
          }
          onKeyDown(e)
        }}
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[86dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none animate-dialog-in motion-reduce:animate-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 id="exp-new-title" className="text-base font-semibold text-foreground">
              新增排查经验
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              沉淀可复用的 WHEN → THEN 排查规则；保存时自动脱敏，拒绝仅与单次故障相关的链接、行号或长 ID。
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" type="button" onClick={onClose} aria-label="关闭">
            <X className="size-4" aria-hidden />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <DraftFields draft={draft} onChange={setDraft} idPrefix="new-experience" />
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">作用范围</span>
            <ScopeMenu
              label="作用范围"
              value={scope}
              onChange={setScope}
              options={[{ value: GLOBAL, label: '全局' }, ...index.projects.map((p) => ({ value: p.key, label: p.label, title: p.key }))]}
            />
          </div>
          {save.error && <ErrorBox error={save.error} />}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-card px-5 py-3.5">
          <Button type="button" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={!ready || save.isPending}>
            {save.isPending && <Spinner className="size-3" />}
            添加并生效
          </Button>
        </div>
      </form>
    </div>,
    document.body,
  )
}

function HistoryModal({ entry, onClose }: { entry: ExperienceItem; onClose: () => void }) {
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
        aria-labelledby="exp-history-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[86dvh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none animate-dialog-in motion-reduce:animate-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="gray" size="xs" className="font-mono">
                E{entry.id}
              </Badge>
              <Badge tone="gray" size="xs">
                {entry.scope}
              </Badge>
            </div>
            <h2 id="exp-history-title" className="mt-1 truncate text-base font-semibold text-foreground">
              {entry.title}
            </h2>
          </div>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" onClick={onClose} aria-label="关闭">
            <X className="size-4" aria-hidden />
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <ExperienceHistory entry={entry} />
        </div>
      </div>
    </div>,
    document.body,
  )
}

function StatusPill({ entry }: { entry: ExperienceItem }) {
  if (entry.status === 'candidate') {
    return (
      <Badge tone="amber" size="xs">
        待确认
      </Badge>
    )
  }
  if (entry.status === 'promoted') {
    return (
      <Badge tone="blue" size="xs">
        已升级为技能
      </Badge>
    )
  }
  if (entry.status === 'retired') {
    return (
      <Badge tone="gray" size="xs">
        已归档
      </Badge>
    )
  }
  if (entry.status === 'active' && entry.promotable) {
    return (
      <Badge tone="blue" size="xs" title={`可以用 log-agent experience promote ${entry.id} 写成技能`}>
        <Sparkles className="size-3" aria-hidden />
        可升级为技能
      </Badge>
    )
  }
  return null
}

function ScoreBadge({ entry }: { entry: ExperienceItem }) {
  const good = entry.helpful >= 3 && entry.harmful === 0
  const warned = entry.harmful > entry.helpful
  return (
    <div
      className={`inline-flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1 font-mono text-xs tabular-nums ${
        warned
          ? 'border-red-200 bg-red-50/70 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300'
          : good
            ? 'border-emerald-200 bg-emerald-50/70 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
            : 'border-border bg-muted/50 text-muted-foreground'
      }`}
    >
      <span className="inline-flex items-center gap-1" title="被采纳后判定为有用的次数">
        <ThumbsUp className="size-3" aria-hidden />
        <span className="sr-only">有用</span>
        {entry.helpful}
      </span>
      {entry.harmful > 0 && (
        <span className="inline-flex items-center gap-1" title="被采纳后判定为误导的次数">
          <ThumbsDown className="size-3" aria-hidden />
          <span className="sr-only">误导</span>
          {entry.harmful}
        </span>
      )}
    </div>
  )
}

function ExperienceCard({ entry, onOpenHistory }: { entry: ExperienceItem; onOpenHistory: (entry: ExperienceItem) => void }) {
  const refresh = useRefresh()
  const toast = useToast()
  const confirm = useConfirm()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Draft>({ title: entry.title, trigger: entry.trigger, strategy: entry.strategy })
  const archived = entry.status === 'retired' || entry.status === 'promoted'

  const status = useMutation({
    mutationFn: (next: 'candidate' | 'active' | 'retired') => api.setExperienceStatus(entry.id, next),
    onSuccess: (item) => {
      refresh()
      toast(item.status === 'active' ? '已生效' : item.status === 'retired' ? '已归档' : '已更新')
    },
  })
  const update = useMutation({
    mutationFn: () =>
      api.updateExperience(entry.id, { title: draft.title.trim(), trigger: draft.trigger.trim(), strategy: draft.strategy.trim() }),
    onSuccess: () => {
      setEditing(false)
      refresh()
      toast('已保存修改')
    },
  })
  const remove = useMutation({
    mutationFn: () => api.deleteExperience(entry.id),
    onSuccess: () => {
      refresh()
      toast(entry.status === 'candidate' ? '已丢弃' : '已删除')
    },
  })
  const busy = status.isPending || update.isPending || remove.isPending
  const viewError = status.error ?? remove.error

  const startEdit = () => {
    setDraft({ title: entry.title, trigger: entry.trigger, strategy: entry.strategy })
    update.reset()
    setEditing(true)
  }

  const askDelete = async () => {
    const ok = await confirm({
      title: '删除这条经验？',
      description: `「${entry.title}」及其投票记录会被永久删除。如果只是暂时不想用，可以选择归档。`,
      confirmLabel: '删除',
      danger: true,
    })
    if (ok) remove.mutate()
  }

  const accentClass =
    entry.status === 'candidate'
      ? 'bg-amber-500'
      : entry.status === 'active' && entry.promotable
        ? 'bg-primary'
        : archived
          ? 'bg-muted-foreground/25'
          : 'bg-border'

  if (editing) {
    const cancel = () => {
      setDraft({ title: entry.title, trigger: entry.trigger, strategy: entry.strategy })
      update.reset()
      setEditing(false)
    }
    const submitEdit = () => {
      if (!busy && draft.title.trim() && draft.strategy.trim()) update.mutate()
    }
    return (
      <li data-motion-key={entry.id} className="relative overflow-hidden rounded-xl border border-primary/40 bg-card p-4 shadow-card">
        <span aria-hidden className={`absolute inset-y-0 left-0 w-[3.5px] ${accentClass}`} />
        <form
          className="space-y-3 pl-1"
          onSubmit={(e) => {
            e.preventDefault()
            submitEdit()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isComposingEvent(e)) {
              e.preventDefault()
              submitEdit()
            } else if (e.key === 'Escape') {
              cancel()
            }
          }}
        >
          <DraftFields draft={draft} onChange={setDraft} idPrefix={`experience-${entry.id}`} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={cancel} disabled={busy}>
              取消
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={busy || !draft.title.trim() || !draft.strategy.trim()}>
              {update.isPending && <Spinner className="size-3" />}
              保存
            </Button>
          </div>
          {update.error && <ErrorBox error={update.error} />}
        </form>
      </li>
    )
  }

  return (
    <li
      data-motion-key={entry.id}
      className={`relative overflow-hidden rounded-xl border border-border shadow-card transition-colors hover:border-input ${
        archived ? 'bg-muted/35' : 'bg-card'
      }`}
    >
      <span aria-hidden className={`absolute inset-y-0 left-0 w-[3.5px] ${accentClass}`} />

      <div className="space-y-3 py-3.5 pl-5 pr-4">
        {/* 卡片头部：标题 + 状态标签 + 评审动作 / 实用度评分 */}
        <div
          className={`flex gap-3 ${entry.status === 'candidate' || entry.status === 'retired' ? 'flex-col sm:flex-row sm:items-start' : 'items-start'}`}
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[11px] font-medium text-muted-foreground">E{entry.id}</span>
              <h3
                className={`text-[14.5px] font-semibold leading-6 [overflow-wrap:anywhere] ${
                  archived ? 'text-muted-foreground' : 'text-foreground'
                }`}
              >
                {entry.title}
              </h3>
              <StatusPill entry={entry} />
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {entry.status === 'candidate' ? (
              <>
                <Button variant="primary" size="xs" disabled={busy} onClick={() => status.mutate('active')}>
                  <Check className="size-3.5" aria-hidden />
                  生效
                </Button>
                <Button variant="ghost" size="xs" className="text-muted-foreground" disabled={busy} onClick={() => remove.mutate()}>
                  <X className="size-3.5" aria-hidden />
                  丢弃
                </Button>
              </>
            ) : (
              <>
                <ScoreBadge entry={entry} />
                {entry.status === 'retired' && (
                  <Button variant="secondary" size="xs" disabled={busy} onClick={() => status.mutate('active')}>
                    <RotateCcw className="size-3" aria-hidden />
                    恢复
                  </Button>
                )}
              </>
            )}

            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={busy}
                aria-label={`${entry.title} 的更多操作`}
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <MoreHorizontal className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-40">
                <DropdownMenuItem onSelect={startEdit}>
                  <Pencil />
                  编辑
                </DropdownMenuItem>
                {entry.status === 'active' && (
                  <DropdownMenuItem onSelect={() => status.mutate('retired')}>
                    <Archive />
                    归档
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => void askDelete()}>
                  <Trash2 />
                  删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* 结构化 WHEN → THEN 内嵌规则块 */}
        <div className="space-y-2 rounded-lg border border-border/80 bg-muted/40 px-3 py-2.5 text-[13px] leading-5">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-2.5">
            <span className="rounded bg-card px-1.5 py-0.5 text-[11px] font-semibold text-muted-foreground ring-1 ring-inset ring-border">
              适用
            </span>
            <p className="text-muted-foreground [overflow-wrap:anywhere]">{entry.trigger || '通用'}</p>
          </div>
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-2.5">
            <span className="rounded bg-brand-soft px-1.5 py-0.5 text-[11px] font-semibold text-brand-strong">策略</span>
            <p className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${archived ? 'text-muted-foreground' : 'text-foreground/90'}`}>
              {entry.strategy}
            </p>
          </div>
        </div>

        {/* 卡片底部元信息 + 快捷操作 */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span
              className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/80"
              title={entry.project ?? '对所有项目生效'}
            >
              {entry.scope}
            </span>
            <span>{ORIGIN_LABEL[entry.origin] ?? entry.origin}</span>
            <span>
              更新于 <time dateTime={entry.updated_at}>{formatDay(entry.updated_at)}</time>
            </span>
          </div>
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => onOpenHistory(entry)}>
              <History className="size-3.5" aria-hidden />
              来历
            </Button>
            <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={startEdit}>
              <Pencil className="size-3" aria-hidden />
              编辑
            </Button>
          </div>
        </div>

        {viewError && <ErrorBox error={viewError} />}
      </div>
    </li>
  )
}

function SummaryStrip({
  index,
  candidatesCount,
  activeCount,
  promotableCount,
  onFilter,
}: {
  index: ExperienceIndex
  candidatesCount: number
  activeCount: number
  promotableCount: number
  onFilter: (tab: FilterTab) => void
}) {
  const client = useQueryClient()
  const toast = useToast()
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings, staleTime: 60_000 })
  const locked = settings.data?.fields.experience_reflection.locked ?? false

  const toggleReflection = useMutation({
    mutationFn: (next: boolean) => api.saveSettings({ values: { experience_reflection: next } }),
    onSuccess: (nextSettings, next) => {
      client.setQueryData(['settings'], nextSettings)
      invalidateSettings(client)
      void client.invalidateQueries({ queryKey: ['experience'] })
      toast(next ? '已开启在线复盘' : '已关闭在线复盘')
    },
    onError: (err: Error) => {
      toast(err.message, 'error')
    },
  })

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-card">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[13px] tabular-nums">
          <button
            type="button"
            onClick={() => onFilter('active')}
            className="inline-flex items-baseline gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
          >
            <span>生效中</span>
            <strong className="font-mono text-sm font-semibold text-foreground">{activeCount}</strong>
          </button>
          <button
            type="button"
            onClick={() => onFilter('candidate')}
            className="inline-flex items-baseline gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
          >
            <span>待确认</span>
            <strong
              className={`font-mono text-sm font-semibold ${candidatesCount > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-foreground'}`}
            >
              {candidatesCount}
            </strong>
          </button>
          <span className="inline-flex items-baseline gap-1.5 text-muted-foreground">
            <span>可升级为技能</span>
            <strong className={`font-mono text-sm font-semibold ${promotableCount > 0 ? 'text-brand-strong' : 'text-foreground'}`}>
              {promotableCount}
            </strong>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <div className="inline-flex items-center gap-2 rounded-full border border-border bg-muted/40 py-1 pl-2.5 pr-2">
            <RefreshCw
              className={`size-3.5 ${index.reflection ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}`}
              aria-hidden
            />
            <span className="text-foreground/85">在线复盘</span>
            <button
              type="button"
              role="switch"
              aria-checked={index.reflection}
              aria-label="开关在线经验复盘"
              title={locked ? '由环境变量或启动参数锁定，无法在网页修改' : index.reflection ? '点击关闭在线复盘' : '点击开启在线复盘'}
              disabled={locked || toggleReflection.isPending}
              onClick={() => toggleReflection.mutate(!index.reflection)}
              className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 ${
                index.reflection ? 'bg-primary' : 'bg-input'
              }`}
            >
              <span
                aria-hidden
                className={`inline-block size-3.5 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none ${
                  index.reflection ? 'translate-x-4' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>
          <Link
            to="/settings"
            hash="experience"
            className="text-xs font-medium text-brand-strong underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            复盘设置 →
          </Link>
        </div>
      </div>

      {!index.enabled && (
        <Notice tone="amber" className="flex items-start gap-2 text-xs">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>经验注入已被配置 experience = false 关闭，下面的经验暂时不会被使用。</span>
        </Notice>
      )}
    </div>
  )
}

export function ExperiencePage() {
  const experience = useQuery({ queryKey: ['experience'], queryFn: api.experience })
  const [addOpen, setAddOpen] = useState(false)
  const [consolidateOpen, setConsolidateOpen] = useState(false)
  const [historyEntry, setHistoryEntry] = useState<ExperienceItem | null>(null)
  const [tab, setTab] = useState<FilterTab>('all')
  const [query, setQuery] = useState('')
  const [scopeFilter, setScopeFilter] = useState(ALL_SCOPES)

  const data = experience.data
  const candidates = useMemo(() => data?.entries.filter((e) => e.status === 'candidate') ?? [], [data])
  const active = useMemo(() => data?.entries.filter((e) => e.status === 'active') ?? [], [data])
  const archived = useMemo(() => data?.entries.filter((e) => e.status === 'retired' || e.status === 'promoted') ?? [], [data])
  const promotableCount = useMemo(() => active.filter((e) => e.promotable).length, [active])
  const canConsolidate = useMemo(() => (data ? consolidateScopeOptions(data).length > 0 : false), [data])

  const filtered = useMemo(() => {
    const base = tab === 'candidate' ? candidates : tab === 'active' ? active : tab === 'archived' ? archived : [...candidates, ...active]
    const needle = query.trim().toLowerCase()
    return base.filter((item) => {
      if (scopeFilter === GLOBAL && item.project !== null) return false
      if (scopeFilter !== ALL_SCOPES && scopeFilter !== GLOBAL && item.project !== scopeFilter) return false
      if (!needle) return true
      const hay = `e${item.id} ${item.title} ${item.trigger} ${item.strategy} ${item.scope}`.toLowerCase()
      return hay.includes(needle)
    })
  }, [tab, candidates, active, archived, query, scopeFilter])

  const tabs: { id: FilterTab; label: string; count: number; amber?: boolean }[] = [
    { id: 'all', label: '全部有效', count: candidates.length + active.length },
    { id: 'candidate', label: '待确认', count: candidates.length, amber: candidates.length > 0 },
    { id: 'active', label: '生效中', count: active.length },
    { id: 'archived', label: '已归档', count: archived.length },
  ]

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar
        actions={
          data && (
            <>
              {canConsolidate && (
                <Button variant="secondary" size="sm" onClick={() => setConsolidateOpen(true)}>
                  <Combine className="size-3.5" aria-hidden />
                  AI 精简合并
                </Button>
              )}
              <Button variant="primary" size="sm" onClick={() => setAddOpen(true)}>
                <Plus className="size-3.5" aria-hidden />
                新增经验
              </Button>
            </>
          )
        }
      >
        <TopBarTitle>排查经验</TopBarTitle>
      </TopBar>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-5 px-4 py-6 sm:px-6">
          {experience.isLoading && <ListSkeleton rows={5} label="加载经验" />}
          {experience.error && <ErrorBox error={experience.error} />}

          {data && (
            <>
              <SummaryStrip
                index={data}
                candidatesCount={candidates.length}
                activeCount={active.length}
                promotableCount={promotableCount}
                onFilter={setTab}
              />

              {/* 统一筛选工具条：状态分段 + 搜索 + 范围 */}
              <div className="flex flex-wrap items-center gap-2.5">
                <div
                  role="tablist"
                  aria-label="按状态筛选经验"
                  className="relative inline-flex items-center gap-0.5 rounded-lg bg-muted p-1"
                >
                  <SegmentThumb active={tab} className="rounded-md" />
                  {tabs.map((t) => {
                    const selected = tab === t.id
                    return (
                      <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        data-segment={t.id}
                        onClick={() => setTab(t.id)}
                        className={`relative inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 ${
                          selected ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <span>{t.label}</span>
                        {t.amber ? (
                          <span className="rounded-full bg-amber-500/15 px-1.5 py-px font-mono text-[10px] font-semibold tabular-nums text-amber-700 dark:text-amber-300">
                            {t.count}
                          </span>
                        ) : (
                          <span className="font-mono text-[11px] tabular-nums opacity-70">{t.count}</span>
                        )}
                      </button>
                    )
                  })}
                </div>

                <div className="relative min-w-[200px] flex-1">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden
                  />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索标题、适用场景或策略…"
                    aria-label="搜索经验"
                    className={inputClass('sm', 'pl-8 pr-7')}
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery('')}
                      aria-label="清空搜索"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" aria-hidden />
                    </button>
                  )}
                </div>

                {data.projects.length > 0 && (
                  <ScopeMenu
                    label="按范围筛选"
                    value={scopeFilter}
                    onChange={setScopeFilter}
                    options={[
                      { value: ALL_SCOPES, label: '全部范围' },
                      { value: GLOBAL, label: '全局' },
                      ...data.projects.map((p) => ({ value: p.key, label: p.label, title: p.key })),
                    ]}
                  />
                )}
              </div>

              {/* Playbook 卡片流 */}
              {filtered.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-card/60">
                  <EmptyState
                    icon={Lightbulb}
                    title={
                      query.trim() || scopeFilter !== ALL_SCOPES
                        ? '没有匹配的经验条目'
                        : tab === 'candidate'
                          ? '没有待确认的候选经验'
                          : tab === 'archived'
                            ? '还没有已归档或已升级的经验'
                            : '还没有生效中的排查经验'
                    }
                  >
                    {query.trim() || scopeFilter !== ALL_SCOPES ? (
                      <p>尝试调整搜索词或切换范围筛选。</p>
                    ) : tab === 'all' && archived.length > 0 ? (
                      <p>当前有 {archived.length} 条已归档经验，可以切换到「已归档」查看，或点击右上角新增一条。</p>
                    ) : (
                      <p>
                        点击右上角「新增经验」手动沉淀，开启在线复盘，或运行{' '}
                        <code className="rounded bg-muted px-1 font-mono text-xs">log-agent eval learn</code> 从评测中学习。
                      </p>
                    )}
                  </EmptyState>
                </div>
              ) : (
                <ListMotion order={filtered.map((e) => e.id).join(',')} className="space-y-3">
                  <ul className="space-y-3">
                    {filtered.map((entry) => (
                      <ExperienceCard key={entry.id} entry={entry} onOpenHistory={setHistoryEntry} />
                    ))}
                  </ul>
                </ListMotion>
              )}

              <p className="truncate font-mono text-xs text-muted-foreground" title={data.path}>
                存储位置：{data.path}
              </p>
            </>
          )}
        </div>
      </div>

      <Presence>{addOpen && data && <AddExperienceModal index={data} onClose={() => setAddOpen(false)} />}</Presence>
      <Presence>
        {consolidateOpen && data && <ExperienceConsolidateModal index={data} onClose={() => setConsolidateOpen(false)} />}
      </Presence>
      <Presence>{historyEntry && <HistoryModal entry={historyEntry} onClose={() => setHistoryEntry(null)} />}</Presence>
    </div>
  )
}

import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Brain, FolderKanban, Globe, Pencil, Search, Sparkles, Trash2, TriangleAlert, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useConfirm, useToast } from '../components/Feedback'
import { ListMotion } from '../components/ListMotion'
import {
  CandidateSection,
  KIND_HINT,
  KIND_SHORT,
  KindBadge,
  MEMORY_FIELD,
  SimilarPrompt,
  useRefreshMemory,
} from '../components/MemoryCandidate'
import { ScopeMenu } from '../components/ScopeMenu'
import { SegmentThumb } from '../components/SegmentThumb'
import { TopBar, TopBarTitle } from '../components/TopBar'
import { Badge, Button, EmptyState, ErrorBox, inputClass, Kbd, ListSkeleton, Notice, Spinner } from '../components/ui'
import { api } from '../lib/api'
import { formatDay } from '../lib/day'
import { isComposingEvent, MOD } from '../lib/shortcuts'
import type { MemoryIndex, MemoryItem, MemoryKind, MemorySaveResult } from '../lib/types'

const GLOBAL = '__global__'
const MAX = 300
const KINDS: MemoryKind[] = ['preference', 'term', 'fact']
const ORIGIN_LABEL: Record<string, string> = { explicit: '手动添加', suggested: '对话确认' }

const KIND_GROUP_META: Record<MemoryKind, { full: string; dot: string }> = {
  preference: { full: '表达偏好', dot: 'bg-sky-500' },
  term: { full: '团队术语', dot: 'bg-emerald-500' },
  fact: { full: '环境事实', dot: 'bg-amber-500' },
}

const MEMORY_STRATEGY_LABEL: Record<string, string> = {
  suggest: '主动建议',
  explicit: '仅显式记住',
  off: '已关闭',
}

type GroupBy = 'scope' | 'kind'

function scopeValue(project: string | null): string {
  return project ?? GLOBAL
}

/** 轻量 Quick-Add 记忆输入条：默认单行不占首屏，输入长内容或触发相似冲突时自然展开 */
function MemoryQuickAdd({ index }: { index: MemoryIndex }) {
  const refresh = useRefreshMemory()
  const toast = useToast()
  const [text, setText] = useState('')
  const [kind, setKind] = useState<MemoryKind>('preference')
  const [scope, setScope] = useState(GLOBAL)
  const [similar, setSimilar] = useState<MemoryItem[] | null>(null)

  const save = useMutation({
    mutationFn: (extra: { replace_id?: number; force?: boolean }) =>
      api.addMemory({ text: text.trim(), kind, project: scope === GLOBAL ? null : scope, ...extra }),
    onSuccess: (result: MemorySaveResult) => {
      if (!result.saved) {
        setSimilar(result.similar)
        return
      }
      setSimilar(null)
      setText('')
      toast(result.updated ? '已更新这条记忆' : '已记住')
      refresh()
    },
  })

  const submit = () => {
    if (text.trim() && !save.isPending) save.mutate({})
  }

  const chooseKind = (next: MemoryKind) => {
    setKind(next)
    setSimilar(null)
    // 表达偏好默认全局；术语、事实挂在项目上，与 CLI 的默认归类一致
    if (next === 'preference') setScope(GLOBAL)
    else if (scope === GLOBAL && index.projects.length === 1) setScope(index.projects[0].key)
  }

  const multiline = text.includes('\n') || text.length > 68

  return (
    <section
      aria-labelledby="mem-new"
      className="rounded-xl border border-border bg-card shadow-card transition-[border-color,box-shadow] focus-within:border-ring/60 focus-within:ring-[3px] focus-within:ring-ring/20"
    >
      <h2 id="mem-new" className="sr-only">
        快速新增记忆
      </h2>
      <form
        className="space-y-2.5 p-3"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <div className="flex items-start gap-2.5 px-1">
          <Sparkles className="mt-1.5 size-4 shrink-0 text-brand-strong/80" aria-hidden />
          <div className="min-w-0 flex-1">
            <label htmlFor="mem-text" className="sr-only">
              记忆内容
            </label>
            <textarea
              id="mem-text"
              rows={multiline ? 2 : 1}
              maxLength={MAX}
              value={text}
              onChange={(e) => {
                setText(e.target.value)
                setSimilar(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isComposingEvent(e)) {
                  e.preventDefault()
                  submit()
                }
              }}
              placeholder="快速记住一条偏好、术语或项目事实… 例如：报告先写结论再写证据；“网关”指 account-gateway"
              className="w-full resize-none bg-transparent py-1 text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-2.5">
          <div role="radiogroup" aria-label="记忆类型" className="relative inline-flex rounded-lg bg-muted p-0.5">
            <SegmentThumb active={kind} className="rounded-md" />
            {KINDS.map((k) => (
              <label
                key={k}
                data-segment={k}
                title={KIND_HINT[k]}
                className={`relative cursor-pointer rounded-md px-2.5 py-1 text-xs transition-colors focus-within:ring-2 focus-within:ring-ring/40 ${
                  kind === k ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <input type="radio" name="mem-kind" value={k} checked={kind === k} onChange={() => chooseKind(k)} className="sr-only" />
                {KIND_SHORT[k]}
              </label>
            ))}
          </div>

          <ScopeMenu
            label="作用范围"
            value={scope}
            onChange={(next) => {
              setScope(next)
              setSimilar(null)
            }}
            options={[{ value: GLOBAL, label: '全局' }, ...index.projects.map((p) => ({ value: p.key, label: p.label, title: p.key }))]}
          />

          <div className="ml-auto flex items-center gap-2.5">
            {text.length > 0 && (
              <span
                className={`font-mono text-[11px] tabular-nums ${
                  text.length > MAX - 30 ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground'
                }`}
              >
                {text.length}/{MAX}
              </span>
            )}
            <Button type="submit" variant="primary" size="xs" className="h-7 px-3" disabled={!text.trim() || save.isPending}>
              {save.isPending && <Spinner className="size-3" />}
              <span>记住</span>
              <Kbd className="ml-0.5 hidden border-white/25 bg-white/15 px-1 text-[10px] text-primary-foreground sm:inline-flex">
                {MOD}↵
              </Kbd>
            </Button>
          </div>
        </div>

        {similar && (
          <SimilarPrompt
            similar={similar}
            busy={save.isPending}
            onReplace={(id) => save.mutate({ replace_id: id })}
            onForce={() => save.mutate({ force: true })}
            onCancel={() => setSimilar(null)}
          />
        )}
        {save.error && <ErrorBox error={save.error} />}
      </form>
    </section>
  )
}

function MemoryLedgerRow({ memory, groupBy }: { memory: MemoryItem; groupBy: GroupBy }) {
  const refresh = useRefreshMemory()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(memory.text)
  const confirm = useConfirm()
  const toast = useToast()

  const update = useMutation({
    mutationFn: () => api.updateMemory(memory.id, text.trim()),
    onSuccess: () => {
      setEditing(false)
      refresh()
      toast('已更新这条记忆')
    },
  })
  const remove = useMutation({
    mutationFn: () => api.deleteMemory(memory.id),
    onSuccess: () => {
      refresh()
      toast('已删除这条记忆', {
        tone: 'info',
        action: {
          label: '撤销',
          onClick: () => {
            void api
              .addMemory({ text: memory.text, kind: memory.kind, project: memory.project, force: true })
              .then(() => {
                refresh()
                toast('已恢复这条记忆')
              })
              .catch(() => {
                toast('恢复失败，请重新添加', 'error')
              })
          },
        },
      })
    },
  })

  const commit = () => {
    if (update.isPending) return
    if (text.trim() && text.trim() !== memory.text) update.mutate()
    else setEditing(false)
  }
  const cancel = () => {
    setText(memory.text)
    update.reset()
    setEditing(false)
  }

  return (
    <li
      data-motion-key={memory.id}
      className="group flex flex-col gap-2 px-4 py-2.5 transition-colors hover:bg-accent/35 sm:flex-row sm:items-center sm:gap-3"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        {groupBy === 'scope' ? (
          <div className="mt-0.5 shrink-0">
            <KindBadge kind={memory.kind} />
          </div>
        ) : (
          <span
            className="mt-1 shrink-0 rounded bg-muted px-1.5 py-px font-mono text-[11px] text-muted-foreground"
            title={memory.project ?? '对所有项目生效'}
          >
            {memory.scope_label}
          </span>
        )}
        <div className="min-w-0 flex-1">
          {editing ? (
            <div className="space-y-2">
              <label htmlFor={`edit-${memory.id}`} className="sr-only">
                编辑记忆
              </label>
              <textarea
                id={`edit-${memory.id}`}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isComposingEvent(e)) commit()
                  if (e.key === 'Escape') cancel()
                }}
                rows={2}
                maxLength={MAX}
                autoFocus
                className={`${MEMORY_FIELD} resize-none`}
              />
              <div className="flex gap-2">
                <Button variant="primary" size="xs" disabled={update.isPending || !text.trim()} onClick={commit}>
                  保存
                </Button>
                <Button variant="ghost" size="xs" onClick={cancel}>
                  取消
                </Button>
              </div>
            </div>
          ) : (
            <p className="whitespace-pre-wrap text-[13.5px] leading-6 text-foreground [overflow-wrap:anywhere]">{memory.text}</p>
          )}
          {(update.error || remove.error) && (
            <div className="mt-2">
              <ErrorBox error={update.error ?? remove.error} />
            </div>
          )}
        </div>
      </div>

      {!editing && (
        <div className="flex shrink-0 items-center justify-between gap-3 pl-9 text-xs tabular-nums text-muted-foreground sm:justify-end sm:pl-0">
          <span className="flex items-center gap-1.5 whitespace-nowrap text-[11px]">
            <span>{ORIGIN_LABEL[memory.origin] ?? memory.origin}</span>
            <span aria-hidden>·</span>
            <time dateTime={memory.updated_at}>{formatDay(memory.updated_at)}</time>
          </span>
          <div className="flex items-center gap-0.5 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground"
              onClick={() => {
                setText(memory.text)
                update.reset()
                setEditing(true)
              }}
              aria-label="编辑这条记忆"
            >
              <Pencil className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground hover:text-red-600"
              disabled={remove.isPending}
              onClick={async () => {
                const ok = await confirm({
                  title: '删除这条记忆？',
                  description: `「${memory.text}」删除后，之后的分析不会再参考它。`,
                  confirmLabel: '删除',
                  danger: true,
                })
                if (ok) remove.mutate()
              }}
              aria-label="删除这条记忆"
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        </div>
      )}
    </li>
  )
}

interface LedgerGroup {
  key: string
  title: string
  titleMono?: boolean
  titleTooltip?: string
  hint?: string
  dotClass?: string
  icon?: 'global' | 'project'
  items: MemoryItem[]
}

function MemoryLedger({ index }: { index: MemoryIndex }) {
  const [groupBy, setGroupBy] = useState<GroupBy>('scope')
  const [kindFilter, setKindFilter] = useState<MemoryKind | 'all'>('all')
  const [scopeFilter, setScopeFilter] = useState('all')
  const [q, setQ] = useState('')

  const scopes = useMemo(() => {
    const map = new Map<string, string>()
    for (const m of index.memories) map.set(scopeValue(m.project), m.scope_label)
    return [...map.entries()]
  }, [index.memories])
  const effectiveScope = scopeFilter === 'all' || scopes.some(([value]) => value === scopeFilter) ? scopeFilter : 'all'

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return index.memories.filter((m) => {
      if (kindFilter !== 'all' && m.kind !== kindFilter) return false
      if (effectiveScope !== 'all' && scopeValue(m.project) !== effectiveScope) return false
      if (!needle) return true
      const hay = `${m.text} ${m.scope_label} ${m.project ?? ''} ${KIND_SHORT[m.kind]}`.toLowerCase()
      return hay.includes(needle)
    })
  }, [index.memories, kindFilter, effectiveScope, q])

  const groups = useMemo<LedgerGroup[]>(() => {
    if (groupBy === 'kind') {
      return KINDS.map((k) => ({
        key: `kind:${k}`,
        title: KIND_GROUP_META[k].full,
        hint: KIND_HINT[k],
        dotClass: KIND_GROUP_META[k].dot,
        items: filtered.filter((m) => m.kind === k),
      })).filter((g) => g.items.length > 0)
    }

    const byScope = new Map<string, LedgerGroup>()
    for (const item of filtered) {
      const key = scopeValue(item.project)
      const existing = byScope.get(key)
      if (existing) {
        existing.items.push(item)
      } else {
        byScope.set(key, {
          key: `scope:${key}`,
          title: item.scope_label,
          titleMono: item.project !== null,
          titleTooltip: item.project ?? '对所有项目生效',
          icon: item.project === null ? 'global' : 'project',
          items: [item],
        })
      }
    }
    return [...byScope.values()].sort((a, b) => {
      if (a.key === `scope:${GLOBAL}`) return -1
      if (b.key === `scope:${GLOBAL}`) return 1
      return a.title.localeCompare(b.title)
    })
  }, [filtered, groupBy])

  const hasFilters = kindFilter !== 'all' || effectiveScope !== 'all' || q.trim() !== ''
  const clearFilters = () => {
    setKindFilter('all')
    setScopeFilter('all')
    setQ('')
  }

  return (
    <div className="space-y-4">
      {/* 账本工具栏：分组维度切换 + 次级筛选 + 搜索 */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div role="tablist" aria-label="记忆分组方式" className="relative inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
          <SegmentThumb active={groupBy} className="rounded-md" />
          {(
            [
              { id: 'scope', label: '按项目范围分组' },
              { id: 'kind', label: '按类型分组' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={groupBy === opt.id}
              data-segment={opt.id}
              onClick={() => setGroupBy(opt.id)}
              className={`relative rounded-md px-2.5 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 ${
                groupBy === opt.id ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* 次级过滤：按范围分组时允许按类型过滤，按类型分组时允许按范围过滤 */}
        {groupBy === 'scope' ? (
          <div role="group" aria-label="按类型筛选" className="relative inline-flex gap-0.5 rounded-lg bg-muted/70 p-0.5">
            <SegmentThumb active={kindFilter} className="rounded-md" />
            {([{ id: 'all', label: '全部类型' }, ...KINDS.map((k) => ({ id: k, label: KIND_SHORT[k] }))] as const).map((opt) => (
              <button
                key={opt.id}
                type="button"
                data-segment={opt.id}
                aria-pressed={kindFilter === opt.id}
                onClick={() => setKindFilter(opt.id)}
                className={`relative rounded-md px-2 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 ${
                  kindFilter === opt.id ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        ) : (
          scopes.length > 1 && (
            <ScopeMenu
              label="按范围筛选"
              prefix="范围"
              value={effectiveScope}
              onChange={setScopeFilter}
              options={[{ value: 'all', label: '全部范围' }, ...scopes.map(([value, label]) => ({ value, label }))]}
            />
          )
        )}

        <div className="relative min-w-[180px] flex-1 sm:ml-auto sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索记忆内容或项目…"
            aria-label="搜索记忆"
            className={inputClass('sm', 'pl-8 pr-7 text-xs')}
          />
          {q && (
            <button
              type="button"
              onClick={() => setQ('')}
              aria-label="清空搜索"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>
      </div>

      {/* 分组知识账本主体 */}
      {index.memories.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card/60">
          <EmptyState icon={Brain} title="还没有记忆">
            在上方输入条快速添加，或在对话里说“记住……”。
          </EmptyState>
        </div>
      ) : groups.length === 0 ? (
        <div className="flex animate-fade-in flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-card/60 px-6 py-12 text-center">
          <p className="text-sm font-medium text-foreground">没有符合条件的记忆</p>
          {hasFilters && (
            <Button size="sm" onClick={clearFilters}>
              清除筛选
            </Button>
          )}
        </div>
      ) : (
        <div className="space-y-3.5">
          {groups.map((group) => (
            <section
              key={group.key}
              aria-label={group.title}
              className="overflow-hidden rounded-xl border border-border bg-card shadow-card"
            >
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-4 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  {group.dotClass ? (
                    <span aria-hidden className={`size-2 shrink-0 rounded-full ${group.dotClass}`} />
                  ) : group.icon === 'global' ? (
                    <Globe className="size-3.5 shrink-0 text-brand-strong" aria-hidden />
                  ) : (
                    <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  )}
                  <h2
                    title={group.titleTooltip}
                    className={`truncate text-xs font-semibold text-foreground ${group.titleMono ? 'font-mono' : ''}`}
                  >
                    {group.title}
                  </h2>
                  {group.hint && <span className="hidden text-[11px] text-muted-foreground sm:inline">· {group.hint}</span>}
                </div>
                <Badge tone="gray" size="xs" className="font-mono tabular-nums">
                  {group.items.length} 条
                </Badge>
              </header>
              <ListMotion order={group.items.map((m) => m.id).join(',')} disabled={q.trim() !== ''}>
                <ul className="divide-y divide-border">
                  {group.items.map((m) => (
                    <MemoryLedgerRow key={m.id} memory={m} groupBy={groupBy} />
                  ))}
                </ul>
              </ListMotion>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}

export function MemoryPage() {
  const memory = useQuery({ queryKey: ['memory'], queryFn: api.memory })
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings, staleTime: 60_000 })
  const data = memory.data
  const strategy = String(settings.data?.fields.memory.effective ?? 'suggest')
  const strategyLabel = MEMORY_STRATEGY_LABEL[strategy] ?? strategy

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar
        actions={
          <Link
            to="/settings"
            hash="defaults"
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground/85 shadow-card transition-colors hover:border-input hover:bg-accent"
          >
            <span aria-hidden className={`size-1.5 rounded-full ${strategy === 'off' ? 'bg-muted-foreground' : 'bg-primary'}`} />
            <span>策略：{strategyLabel}</span>
            <span className="text-brand-strong">设置 →</span>
          </Link>
        }
      >
        <TopBarTitle>长期记忆</TopBarTitle>
        {data && (
          <Badge tone="gray" size="xs" className="font-mono tabular-nums">
            {data.memories.length} 条
          </Badge>
        )}
        {data && data.pending.length > 0 && (
          <Badge tone="amber" size="xs" dot className="tabular-nums">
            {data.pending.length} 条待确认
          </Badge>
        )}
      </TopBar>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-5 px-4 py-6 sm:px-6">
          {memory.isLoading && <ListSkeleton rows={5} label="加载记忆" />}
          {memory.error && <ErrorBox error={memory.error} />}

          {strategy === 'off' && (
            <Notice tone="amber" className="flex items-start gap-2 text-xs">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span>
                长期记忆当前已关闭，分析时不会读取或提议新记忆。可在
                <Link to="/settings" hash="defaults" className="mx-1 font-medium underline underline-offset-2">
                  设置 → 分析与智能
                </Link>
                中重新开启。
              </span>
            </Notice>
          )}

          {data && (
            <>
              <CandidateSection candidates={data.pending} />
              <MemoryQuickAdd index={data} />
              <MemoryLedger index={data} />
              <p className="truncate font-mono text-xs text-muted-foreground" title={data.path}>
                存储位置：{data.path}
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
